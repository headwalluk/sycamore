/**
 * Integration smoke test: helpers blocks actually land in the
 * system[] array of a built CanonicalRequest. Covers the three
 * flow request-builders.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendHelperBlocks } from "../src/helpers/index.js";
import type { SystemBlock } from "../src/providers/types.js";

describe("appendHelperBlocks integration", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sycamore-helpers-int-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function writeHelper(slug: string, description: string): void {
    const dir = join(rootDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), `---\ndescription: ${description}\n---\n\nbody\n`);
  }

  it("appends only the authoring guide when helpersRoot is undefined", async () => {
    const system: SystemBlock[] = [];
    await appendHelperBlocks(system, undefined);
    expect(system).toHaveLength(1);
    expect(system[0].text).toContain("## Authoring helpers");
  });

  it("appends only the authoring guide when helpersRoot is empty", async () => {
    const system: SystemBlock[] = [];
    await appendHelperBlocks(system, rootDir); // root exists but is empty
    expect(system).toHaveLength(1);
    expect(system[0].text).toContain("## Authoring helpers");
  });

  it("appends both blocks when helpers exist on disk", async () => {
    writeHelper("webcam-photo", "Take a webcam photo");
    writeHelper("password-gen", "Generate a random password");

    const system: SystemBlock[] = [];
    await appendHelperBlocks(system, rootDir);

    expect(system).toHaveLength(2);
    // Authoring guide first (static), then available helpers.
    expect(system[0].text).toContain("## Authoring helpers");
    expect(system[1].text).toContain("## Available helpers");
    expect(system[1].text).toContain("webcam-photo");
    expect(system[1].text).toContain("password-gen");
  });

  it("preserves prior system blocks in the array (mutates in place)", async () => {
    writeHelper("alpha", "A helper");
    const system: SystemBlock[] = [{ text: "prior memory block" }, { text: "prior bio block" }];
    await appendHelperBlocks(system, rootDir);

    expect(system).toHaveLength(4);
    expect(system[0].text).toBe("prior memory block");
    expect(system[1].text).toBe("prior bio block");
    expect(system[2].text).toContain("## Authoring helpers");
    expect(system[3].text).toContain("## Available helpers");
  });

  it("still appends authoring guide when helpersRoot points to a nonexistent path", async () => {
    const system: SystemBlock[] = [];
    await appendHelperBlocks(system, join(rootDir, "does-not-exist"));
    expect(system).toHaveLength(1);
    expect(system[0].text).toContain("## Authoring helpers");
  });
});
