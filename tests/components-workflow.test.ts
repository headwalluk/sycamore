import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HubClient } from "../src/components/hub-client.js";
import { currentContentHash, scanInstalled } from "../src/components/installed.js";
import { readManifest, writeStarterManifest } from "../src/components/manifest.js";
import { readMarker } from "../src/components/marker.js";
import {
  adoptComponent,
  installComponent,
  rollbackComponent,
  setPinned,
  updateComponents,
  type OperationContext,
} from "../src/components/operations.js";
import { componentPathsFor } from "../src/components/paths.js";
import { publishComponent } from "../src/components/publish.js";
import {
  createFakeHub,
  FAIL_CHECK_FILE,
  FAKE_HUB_URL,
  installFakeHubFetch,
  type FakeHub,
} from "./helpers/fake-hub.js";

const SLUG = "email-maildir";
const README = `---
name: Email (Maildir)
description: Search a Maildir with mu
---

# Email (Maildir)
`;

/** One Sycamore instance: its own helpers directory and data directory. */
function makeInstance(root: string, name: string): OperationContext {
  const helpersRoot = join(root, name, "helpers");
  mkdirSync(helpersRoot, { recursive: true });
  return {
    client: new HubClient(FAKE_HUB_URL, `token-${name}`),
    paths: componentPathsFor(helpersRoot, join(root, name, "data")),
    hubUrl: FAKE_HUB_URL,
    cacheKeep: 3,
  };
}

function writeHelper(helpersRoot: string, script: string): string {
  const dir = join(helpersRoot, SLUG);
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "README.md"), README);
  writeFileSync(join(dir, "bin", "search"), script, { mode: 0o755 });
  return dir;
}

function setVersion(dir: string, version: string): void {
  const path = join(dir, "component.json");
  const manifest = JSON.parse(readFileSync(path, "utf-8")) as { version: string };
  manifest.version = version;
  writeFileSync(path, JSON.stringify(manifest, null, 2));
}

describe("components: publish, approve, install, update, roll back", () => {
  let root: string;
  let hub: FakeHub;
  let owner: OperationContext;
  let other: OperationContext;
  let ownerDir: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "sycamore-components-"));
    hub = createFakeHub();
    installFakeHubFetch(hub);
    owner = makeInstance(root, "coop");
    other = makeInstance(root, "zee");
    ownerDir = writeHelper(owner.paths.helpersRoot, "#!/bin/sh\necho v1\n");
    await writeStarterManifest(ownerDir);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await hub.app.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("publish --init writes a starter manifest with the executable files", async () => {
    const manifest = await readManifest(ownerDir);
    expect(manifest).toEqual({
      type: "helper",
      slug: SLUG,
      version: "1.0.0",
      executables: ["bin/search"],
      requires: { commands: [], npm: [], pip: [] },
    });
    await expect(writeStarterManifest(ownerDir)).rejects.toThrow(/already exists/);
  });

  it("publishing registers the component, submits the release and marks the owner's folder", async () => {
    const result = await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, {
      changelog: "First release.",
      isDraftOnly: false,
    });

    expect(result.isNewComponent).toBe(true);
    expect(result.isSubmitted).toBe(true);
    expect(result.release.status).toBe("in_review");
    const marker = readMarker(ownerDir);
    expect(marker?.version).toBe("1.0.0");
    expect(marker?.content_hash).toBe(await currentContentHash(ownerDir));
  });

  it("a failed check leaves a draft and no marker, and publishing again reuses the draft", async () => {
    writeFileSync(join(ownerDir, FAIL_CHECK_FILE), "state");
    const failed = await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, {
      isDraftOnly: false,
    });
    expect(failed.isSubmitted).toBe(false);
    expect(failed.release.status).toBe("draft");
    expect(readMarker(ownerDir)).toBeNull();

    rmSync(join(ownerDir, FAIL_CHECK_FILE));
    const fixed = await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, {
      isDraftOnly: false,
    });
    expect(fixed.isNewComponent).toBe(false);
    expect(fixed.release.status).toBe("in_review");
    expect(hub.components.get(`helper/${SLUG}`)?.releases).toHaveLength(1);
  });

  it("another instance installs the approved release with its modes, marker and cache", async () => {
    await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, { isDraftOnly: false });
    await expect(installComponent(other, { type: "helper", slug: SLUG }, "keep")).rejects.toThrow(
      /no published release/,
    );
    hub.approve(SLUG, "1.0.0");

    const outcome = await installComponent(other, { type: "helper", slug: SLUG }, "keep");

    const installed = join(other.paths.helpersRoot, SLUG);
    expect(outcome.version).toBe("1.0.0");
    expect(readFileSync(join(installed, "bin", "search"), "utf-8")).toContain("echo v1");
    expect(statSync(join(installed, "bin", "search")).mode & 0o777).toBe(0o755);
    expect(statSync(join(installed, "README.md")).mode & 0o777).toBe(0o644);
    expect(readMarker(installed)?.content_hash).toBe(readMarker(ownerDir)?.content_hash);
    expect(existsSync(join(other.paths.cacheRoot, "helper", SLUG, `${SLUG}-1.0.0.zip`))).toBe(true);
    expect(existsSync(join(other.paths.helpersRoot, `.${SLUG}.staging`))).toBe(false);
  });

  it("refuses a hand-made copy, adopts one that matches, and replaces one that doesn't", async () => {
    await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, { isDraftOnly: false });
    hub.approve(SLUG, "1.0.0");

    // A matching hand-made copy (the scp case): adopt it.
    const copy = writeHelper(other.paths.helpersRoot, "#!/bin/sh\necho v1\n");
    writeFileSync(join(copy, "component.json"), readFileSync(join(ownerDir, "component.json")));
    await expect(installComponent(other, { type: "helper", slug: SLUG }, "keep")).rejects.toThrow(
      /hand-made/,
    );
    expect((await adoptComponent(other, { type: "helper", slug: SLUG })).version).toBe("1.0.0");

    // A different hand-made copy can't be adopted, but can be replaced.
    rmSync(copy, { recursive: true });
    writeHelper(other.paths.helpersRoot, "#!/bin/sh\necho mine\n");
    writeFileSync(join(copy, "component.json"), readFileSync(join(ownerDir, "component.json")));
    await expect(adoptComponent(other, { type: "helper", slug: SLUG })).rejects.toThrow(
      /matches no published release/,
    );
    const outcome = await installComponent(other, { type: "helper", slug: SLUG }, "move_aside");
    expect(outcome.movedAsideTo).not.toBeNull();
    expect(readFileSync(join(outcome.movedAsideTo ?? "", "bin", "search"), "utf-8")).toContain(
      "mine",
    );
    expect(readMarker(copy)?.version).toBe("1.0.0");
  });

  it("update installs a newer approved release, skipping pinned and locally modified copies", async () => {
    await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, { isDraftOnly: false });
    hub.approve(SLUG, "1.0.0");
    await installComponent(other, { type: "helper", slug: SLUG }, "keep");

    writeFileSync(join(ownerDir, "bin", "search"), "#!/bin/sh\necho v2\n");
    setVersion(ownerDir, "1.1.0");
    await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, { isDraftOnly: false });

    // Not approved yet: nothing to update.
    expect((await updateComponents(other)).current).toEqual([SLUG]);
    hub.approve(SLUG, "1.1.0");

    setPinned(other.paths, { type: "helper", slug: SLUG }, true);
    expect((await updateComponents(other)).skipped[0].reason).toMatch(/pinned/);
    setPinned(other.paths, { type: "helper", slug: SLUG }, false);

    const installed = join(other.paths.helpersRoot, SLUG);
    writeFileSync(join(installed, "README.md"), `${README}\nLocal note.\n`);
    expect((await updateComponents(other)).skipped[0].reason).toMatch(/changed locally/);
    writeFileSync(join(installed, "README.md"), README);

    const summary = await updateComponents(other);
    expect(summary.updated.map((outcome) => outcome.version)).toEqual(["1.1.0"]);
    expect(readFileSync(join(installed, "bin", "search"), "utf-8")).toContain("echo v2");

    // The owner's own copy is up to date once approved.
    expect((await updateComponents(owner)).current).toEqual([SLUG]);
  });

  it("rollback reinstalls the previous release from the cache, without the hub", async () => {
    await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, { isDraftOnly: false });
    hub.approve(SLUG, "1.0.0");
    await installComponent(other, { type: "helper", slug: SLUG }, "keep");
    writeFileSync(join(ownerDir, "bin", "search"), "#!/bin/sh\necho v2\n");
    setVersion(ownerDir, "1.1.0");
    await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, { isDraftOnly: false });
    hub.approve(SLUG, "1.1.0");
    await updateComponents(other);

    vi.unstubAllGlobals(); // the hub is now unreachable
    const outcome = await rollbackComponent(
      other.paths,
      { type: "helper", slug: SLUG },
      { hubUrl: FAKE_HUB_URL, cacheKeep: 3 },
    );

    expect(outcome.version).toBe("1.0.0");
    const installed = join(other.paths.helpersRoot, SLUG);
    expect(readFileSync(join(installed, "bin", "search"), "utf-8")).toContain("echo v1");
  });

  it("a download that doesn't match the hub's hash installs nothing", async () => {
    await publishComponent(owner.client, FAKE_HUB_URL, ownerDir, { isDraftOnly: false });
    hub.approve(SLUG, "1.0.0");
    hub.corruptDownload(SLUG, "1.0.0");

    await expect(installComponent(other, { type: "helper", slug: SLUG }, "keep")).rejects.toThrow(
      /SHA-256/,
    );
    expect(await scanInstalled(other.paths.helpersRoot)).toEqual([]);
  });
});

describe("component.json requires", () => {
  it("refuses an apt list, which would tie a helper to one distribution", async () => {
    const { parseManifest } = await import("../src/components/manifest.js");
    const manifest = JSON.stringify({
      type: "helper",
      slug: "email-maildir",
      version: "1.0.0",
      requires: { commands: ["mu"], apt: ["maildir-utils"] },
    });
    expect(() => parseManifest(manifest)).toThrow(/requires\.apt is not one of commands, npm, pip/);
  });
});

describe("editors' leftovers", () => {
  it("are left out of the zip and the hash, and don't make a folder look modified", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } = await import("node:fs");
    const { readComponentFolder, isEditorLeftover } =
      await import("../src/components/content-hash.js");
    const { currentContentHash } = await import("../src/components/installed.js");
    const dir = mkdtempSync(join(tmpdir(), "sycamore-leftovers-"));
    try {
      mkdirSync(join(dir, "bin"));
      const manifest = {
        type: "helper",
        slug: "leftovers",
        version: "1.0.0",
        executables: ["bin/run"],
      };
      writeFileSync(join(dir, "component.json"), JSON.stringify(manifest));
      writeFileSync(join(dir, "bin", "run"), "#!/bin/sh\n");
      const clean = await currentContentHash(dir);

      writeFileSync(join(dir, "component.json~"), "{}");
      writeFileSync(join(dir, "#component.json#"), "{}");
      writeFileSync(join(dir, "bin", ".run.swp"), "x");
      symlinkSync("coop@host.1234", join(dir, ".#component.json")); // Emacs' lock file

      const skipped: string[] = [];
      const files = await readComponentFolder(dir, skipped);
      expect(files.map((file) => file.path).sort()).toEqual(["bin/run", "component.json"]);
      expect(skipped.sort()).toEqual([
        "#component.json#",
        ".#component.json",
        "bin/.run.swp",
        "component.json~",
      ]);
      expect(await currentContentHash(dir)).toBe(clean);
      expect(isEditorLeftover("README.md")).toBe(false);
      expect(isEditorLeftover("#")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
