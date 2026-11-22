/**
 * Recovery from an install interrupted mid-swap. The swap renames the
 * installed helper to `.<slug>.old` (or moves it into `replaced/`) and then
 * renames `.<slug>.staging` into place; a crash between the two leaves no
 * helper. Each test lays out what a crash at one point leaves behind.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recoverInterruptedSwaps, withComponentsLock } from "../src/components/install.js";
import { writeMarker } from "../src/components/marker.js";
import { componentPathsFor, type ComponentPaths } from "../src/components/paths.js";

const SLUG = "larkspur-notes";

let root: string;
let paths: ComponentPaths;

function helperCopy(dir: string, version: string, withMarker: boolean): void {
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "notes"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  if (withMarker) {
    writeMarker(dir, {
      hub: "https://hub.example.test",
      type: "helper",
      slug: SLUG,
      version,
      content_hash: `sha256:${version}`,
      pinned: false,
      installed_at: "2026-11-22T12:00:00.000Z",
    });
  }
}

const destination = (): string => join(paths.helpersRoot, SLUG);
const staging = (): string => join(paths.helpersRoot, `.${SLUG}.staging`);
const old = (): string => join(paths.helpersRoot, `.${SLUG}.old`);
const script = (): string => readFileSync(join(destination(), "bin", "notes"), "utf-8");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sycamore-swap-"));
  const helpersRoot = join(root, "helpers");
  mkdirSync(helpersRoot, { recursive: true });
  paths = componentPathsFor(helpersRoot, join(root, "data"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("recoverInterruptedSwaps", () => {
  it("finishes the install when the crash came after the old copy moved out", async () => {
    helperCopy(old(), "1.0.0", true);
    helperCopy(staging(), "1.1.0", true);

    const recoveries = await recoverInterruptedSwaps(paths);

    expect(recoveries).toEqual([{ slug: SLUG, action: "finished_install" }]);
    expect(script()).toContain("1.1.0");
    expect(existsSync(staging())).toBe(false);
    expect(existsSync(old())).toBe(false);
  });

  it("finishes a move-aside install whose old copy went to replaced/", async () => {
    helperCopy(staging(), "1.1.0", true);

    const recoveries = await recoverInterruptedSwaps(paths);

    expect(recoveries).toEqual([{ slug: SLUG, action: "finished_install" }]);
    expect(script()).toContain("1.1.0");
  });

  it("puts the old copy back when the staging copy never got its marker", async () => {
    helperCopy(old(), "1.0.0", true);
    helperCopy(staging(), "1.1.0", false);

    const recoveries = await recoverInterruptedSwaps(paths);

    expect(recoveries).toEqual([{ slug: SLUG, action: "restored_previous" }]);
    expect(script()).toContain("1.0.0");
    expect(existsSync(staging())).toBe(false);
  });

  it("only tidies up when the helper is already in place", async () => {
    helperCopy(destination(), "1.1.0", true);
    helperCopy(old(), "1.0.0", true);

    const recoveries = await recoverInterruptedSwaps(paths);

    expect(recoveries).toEqual([{ slug: SLUG, action: "removed_leftovers" }]);
    expect(script()).toContain("1.1.0");
    expect(existsSync(old())).toBe(false);
  });

  it("leaves a tree with no leftovers alone", async () => {
    helperCopy(destination(), "1.0.0", true);

    expect(await recoverInterruptedSwaps(paths)).toEqual([]);
    expect(script()).toContain("1.0.0");
  });

  it("runs whenever a components operation takes the lock", async () => {
    helperCopy(old(), "1.0.0", true);
    helperCopy(staging(), "1.1.0", true);

    const seenInBody = await withComponentsLock(paths, "test", async () =>
      existsSync(destination()),
    );

    expect(seenInBody).toBe(true);
    expect(script()).toContain("1.1.0");
  });
});
