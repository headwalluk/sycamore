import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledDocsDir, syncBundledDocs } from "../src/docs-sync.js";
import { resolveDirectories } from "../src/directories.js";

describe("bundledDocsDir", () => {
  it("resolves to the repo's docs/ directory, which has the shipped TOC.md", () => {
    const dir = bundledDocsDir();
    expect(dir.endsWith("/docs")).toBe(true);
    expect(existsSync(join(dir, "TOC.md"))).toBe(true);
  });
});

describe("resolveDirectories — docs path", () => {
  it("places docs under the home's XDG data dir for a home override", () => {
    const dirs = resolveDirectories({}, "/tmp/testhome");
    expect(dirs.docs).toBe("/tmp/testhome/.local/share/sycamore/docs");
  });

  it("honours a [directories].docs override", () => {
    const dirs = resolveDirectories({ docs: "/custom/docs" }, "/tmp/testhome");
    expect(dirs.docs).toBe("/custom/docs");
  });
});

describe("syncBundledDocs", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-docsync-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("mirrors a source docs tree into the target, overwriting stale content", () => {
    const source = join(root, "src-docs");
    mkdirSync(join(source, "sub"), { recursive: true });
    writeFileSync(join(source, "TOC.md"), "fresh toc");
    writeFileSync(join(source, "sub", "a.md"), "a");

    const target = join(root, "data", "docs");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "TOC.md"), "stale toc");

    syncBundledDocs(target, source);

    expect(readFileSync(join(target, "TOC.md"), "utf-8")).toBe("fresh toc");
    expect(readFileSync(join(target, "sub", "a.md"), "utf-8")).toBe("a");
  });

  it("prunes target files that no longer exist in the source (renamed/removed docs)", () => {
    const source = join(root, "src-docs");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "installation.md"), "current");

    const target = join(root, "data", "docs");
    mkdirSync(target, { recursive: true });
    // A stale file from a previous package version (e.g. the pre-rename
    // numeric-prefixed name) that the source no longer ships.
    writeFileSync(join(target, "02-installation.md"), "stale");
    writeFileSync(join(target, "installation.md"), "old");

    syncBundledDocs(target, source);

    expect(existsSync(join(target, "02-installation.md"))).toBe(false);
    expect(readFileSync(join(target, "installation.md"), "utf-8")).toBe("current");
  });

  it("refuses to mirror when target and source resolve to the same directory", () => {
    const dir = join(root, "docs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "TOC.md"), "keep me");

    syncBundledDocs(dir, dir);

    // The guard must not have deleted the source's own contents.
    expect(readFileSync(join(dir, "TOC.md"), "utf-8")).toBe("keep me");
  });

  it("is a no-op (never throws) when the source directory is missing", () => {
    const target = join(root, "docs");
    expect(() => syncBundledDocs(target, join(root, "nonexistent"))).not.toThrow();
    expect(existsSync(target)).toBe(false);
  });
});
