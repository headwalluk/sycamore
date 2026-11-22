import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanHelpers } from "../src/helpers/scan.js";
import { resetDefaultHelperScanCacheForTests } from "../src/helpers/cache.js";

describe("scanHelpers", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sycamore-helpers-"));
    // Each test gets a fresh cache so we measure scan behaviour
    // independent of any state accumulated by earlier tests in the
    // file (M31.2).
    resetDefaultHelperScanCacheForTests();
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function helper(slug: string, metadataFile: "README.md" | "SKILL.md", content: string): void {
    const dir = join(rootDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, metadataFile), content);
  }

  // ── Empty / absent roots ───────────────────────────────────────

  it("returns [] for a nonexistent root", async () => {
    const { helpers: result } = await scanHelpers(join(rootDir, "doesnotexist"));
    expect(result).toEqual([]);
  });

  it("returns [] for an empty root", async () => {
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toEqual([]);
  });

  it("skips top-level files (non-directories)", async () => {
    writeFileSync(join(rootDir, "random-notes.txt"), "not a helper");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toEqual([]);
  });

  it("skips dotfile directories", async () => {
    helper(".config", "README.md", "---\ndescription: hidden\n---\n");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toEqual([]);
  });

  // ── Happy path ─────────────────────────────────────────────────

  it("parses a single valid helper with README.md", async () => {
    helper("webcam-photo", "README.md", "---\ndescription: Take a webcam photo\n---\n\nbody");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toHaveLength(1);
    expect(result[0].slug).toBe("webcam-photo");
    expect(result[0].description).toBe("Take a webcam photo");
    expect(result[0].metadataFile).toBe("README.md");
    expect(result[0].bodyMarkdown).toBe("body");
  });

  it("parses multiple helpers and sorts by slug", async () => {
    helper("zulu", "README.md", "---\ndescription: Z\n---\n");
    helper("alpha", "README.md", "---\ndescription: A\n---\n");
    helper("mike", "README.md", "---\ndescription: M\n---\n");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result.map((h) => h.slug)).toEqual(["alpha", "mike", "zulu"]);
  });

  // ── README/SKILL resolution ───────────────────────────────────

  it("uses SKILL.md when only SKILL.md is present", async () => {
    helper("pr-review-steps", "SKILL.md", "---\ndescription: Review a PR\n---\n");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toHaveLength(1);
    expect(result[0].metadataFile).toBe("SKILL.md");
    expect(result[0].description).toBe("Review a PR");
  });

  it("prefers README.md over SKILL.md when both have valid frontmatter", async () => {
    const slug = "both";
    const dir = join(rootDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), "---\ndescription: README wins\n---\n");
    writeFileSync(join(dir, "SKILL.md"), "---\ndescription: SKILL ignored\n---\n");

    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toHaveLength(1);
    expect(result[0].metadataFile).toBe("README.md");
    expect(result[0].description).toBe("README wins");
  });

  it("falls through from README.md with no frontmatter to a valid SKILL.md", async () => {
    // Community skill case: github-style README, machine-readable SKILL.
    const slug = "community";
    const dir = join(rootDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), "# Community skill\n\nThis is just a human readme.\n");
    writeFileSync(join(dir, "SKILL.md"), "---\ndescription: Real metadata\n---\n");

    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toHaveLength(1);
    expect(result[0].metadataFile).toBe("SKILL.md");
    expect(result[0].description).toBe("Real metadata");
  });

  it("falls through from malformed README.md to a valid SKILL.md", async () => {
    const slug = "mixed";
    const dir = join(rootDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), "---\ndescription: 42\n---\n"); // wrong type
    writeFileSync(join(dir, "SKILL.md"), "---\ndescription: fallback\n---\n");

    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toHaveLength(1);
    expect(result[0].metadataFile).toBe("SKILL.md");
  });

  // ── Invalid / silently skipped ────────────────────────────────

  it("silently skips directories with no README.md or SKILL.md", async () => {
    mkdirSync(join(rootDir, "just-a-script-no-readme"), { recursive: true });
    writeFileSync(join(rootDir, "just-a-script-no-readme", "doit.sh"), "#!/bin/bash\n");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toEqual([]);
  });

  it("skips directories whose metadata parses but lacks required fields", async () => {
    helper("no-description", "README.md", "---\nname: just-a-name\n---\n");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toEqual([]);
  });

  it("skips helpers with malformed YAML in both README and SKILL", async () => {
    const slug = "broken";
    const dir = join(rootDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), "---\ndescription: 'unterminated\n---\n");
    writeFileSync(join(dir, "SKILL.md"), "---\ndescription: 'also bad\n---\n");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toEqual([]);
  });

  it("continues scanning past a broken helper to reach valid ones", async () => {
    helper("good-1", "README.md", "---\ndescription: One\n---\n");
    helper("broken", "README.md", "---\nname: no-description\n---\n");
    helper("good-2", "README.md", "---\ndescription: Two\n---\n");
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result.map((h) => h.slug)).toEqual(["good-1", "good-2"]);
  });

  // ── Slug vs name ─────────────────────────────────────────────

  it("allows a frontmatter name that differs from the directory slug", async () => {
    helper(
      "webcam-photo",
      "README.md",
      "---\ndescription: Take a photo\nname: Webcam capture\n---\n",
    );
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result).toHaveLength(1);
    expect(result[0].slug).toBe("webcam-photo"); // directory
    expect(result[0].name).toBe("Webcam capture"); // frontmatter display name
  });

  // ── Body preserved ───────────────────────────────────────────

  it("preserves the markdown body for the agent to read via file_read", async () => {
    helper(
      "complex",
      "README.md",
      "---\ndescription: A helper with detailed docs\n---\n\n# Title\n\nSome paragraph.\n\n## Usage\n\n    $ complex --foo\n",
    );
    const { helpers: result } = await scanHelpers(rootDir);
    expect(result[0].bodyMarkdown).toContain("# Title");
    expect(result[0].bodyMarkdown).toContain("## Usage");
  });

  // ── ScanResult shape (M31.1+) ──────────────────────────────────

  it("returns ScanResult with empty arrays for an empty root", async () => {
    const result = await scanHelpers(rootDir);
    expect(result.helpers).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.unknownFields).toEqual([]);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("populates `skipped` with reason for each unparseable directory", async () => {
    helper("ok", "README.md", "---\ndescription: fine\n---\n");
    helper("missing-desc", "README.md", "---\nname: only-name\n---\n");
    helper("bad-yaml", "README.md", "---\n{ invalid: yaml: structure\n---\n");
    mkdirSync(join(rootDir, "no-metadata"), { recursive: true });

    const result = await scanHelpers(rootDir);
    expect(result.helpers).toHaveLength(1);
    expect(result.skipped).toHaveLength(3);

    const reasons = Object.fromEntries(result.skipped.map((s) => [s.slug, s.reason]));
    expect(reasons["missing-desc"]).toBe("missing-required-fields");
    expect(reasons["bad-yaml"]).toBe("yaml-parse-error");
    expect(reasons["no-metadata"]).toBe("no-metadata-file");
  });

  it("aggregates unknown fields across all helpers as a sorted union", async () => {
    helper("skill-a", "SKILL.md", "---\ndescription: A\nintent: prose\ntype: interactive\n---\n");
    helper("skill-b", "SKILL.md", "---\ndescription: B\ntheme: product\nintent: more prose\n---\n");
    helper("clean", "README.md", "---\ndescription: just standard\n---\n");

    const result = await scanHelpers(rootDir);
    expect(result.helpers).toHaveLength(3);
    // Union, sorted, no duplicates — even though `intent` appears in both helpers.
    expect(result.unknownFields).toEqual(["intent", "theme", "type"]);
  });

  it("returns empty unknownFields when every helper uses only known keys", async () => {
    helper("plain", "README.md", "---\ndescription: nothing fancy\n---\n");
    const result = await scanHelpers(rootDir);
    expect(result.unknownFields).toEqual([]);
  });

  it("reports a non-negative scan duration in ms", async () => {
    helper("a", "README.md", "---\ndescription: A\n---\n");
    helper("b", "README.md", "---\ndescription: B\n---\n");
    const result = await scanHelpers(rootDir);
    expect(typeof result.durationMs).toBe("number");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});
