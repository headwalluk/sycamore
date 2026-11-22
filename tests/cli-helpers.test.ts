import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renderHelpersList,
  buildValidationReport,
  renderValidationReport,
  validateHelper,
  type ValidationCheck,
} from "../src/cli/commands/helpers.js";
import { resetDefaultHelperScanCacheForTests } from "../src/helpers/cache.js";
import type { Helper, ScanResult } from "../src/helpers/index.js";

// ── renderHelpersList (pure) ─────────────────────────────────────

function makeHelper(overrides: Partial<Helper> & { slug: string }): Helper {
  const slug = overrides.slug;
  return {
    dirPath: `/helpers/${slug}`,
    metadataFile: "README.md",
    metadataPath: `/helpers/${slug}/README.md`,
    description: "a helper",
    name: slug,
    version: "0.0.0",
    bodyMarkdown: "",
    ...overrides,
  };
}

function makeScanResult(overrides: Partial<ScanResult> = {}): ScanResult {
  return { helpers: [], skipped: [], unknownFields: [], durationMs: 0, ...overrides };
}

describe("renderHelpersList", () => {
  it("renders an uppercased header row and one line per valid helper", () => {
    const out = renderHelpersList(
      makeScanResult({
        helpers: [
          makeHelper({ slug: "webcam-photo", description: "Take a webcam photo" }),
          makeHelper({ slug: "password-gen", description: "Generate a password" }),
        ],
      }),
    );
    expect(out).toMatch(/SLUG\s+NAME\s+VERSION\s+FILE\s+DESCRIPTION/);
    expect(out).toContain("webcam-photo");
    expect(out).toContain("password-gen");
    expect(out).toContain("Take a webcam photo");
  });

  it("truncates an over-long description so the table stays one line per helper", () => {
    const long = "x".repeat(200);
    const out = renderHelpersList(
      makeScanResult({ helpers: [makeHelper({ slug: "big", description: long })] }),
    );
    expect(out).toContain("...");
    expect(out).not.toContain(long);
  });

  it("collapses a multi-line description so it stays on one table row", () => {
    const out = renderHelpersList(
      makeScanResult({
        helpers: [makeHelper({ slug: "multi", description: "first line\nsecond line" })],
      }),
    );
    expect(out).toContain("first line second line");
    // No raw newline inside the rendered description cell.
    expect(out.split("\n").some((line) => line.includes("first line second line"))).toBe(true);
  });

  it("renders a Skipped section naming each directory and its reason", () => {
    const out = renderHelpersList(
      makeScanResult({
        helpers: [makeHelper({ slug: "good" })],
        skipped: [
          { slug: "broken-yaml", reason: "yaml-parse-error", detail: "unexpected end" },
          { slug: "no-readme", reason: "no-metadata-file" },
        ],
      }),
    );
    expect(out).toContain("Skipped (2):");
    expect(out).toContain("broken-yaml");
    expect(out).toContain("yaml-parse-error");
    expect(out).toContain("unexpected end");
    expect(out).toContain("no-metadata-file");
  });

  it("notes unrecognised frontmatter keys seen across the corpus", () => {
    const out = renderHelpersList(
      makeScanResult({
        helpers: [makeHelper({ slug: "good" })],
        unknownFields: ["best_for", "intent"],
      }),
    );
    expect(out).toContain("Additional frontmatter keys seen across helpers: best_for, intent");
  });
});

// ── report builders (pure) ───────────────────────────────────────

describe("buildValidationReport", () => {
  it("is ok when every check passes or warns", () => {
    const checks: ValidationCheck[] = [
      { status: "pass", message: "a" },
      { status: "warn", message: "b" },
    ];
    expect(buildValidationReport(checks).ok).toBe(true);
  });

  it("is not ok when any check fails", () => {
    const checks: ValidationCheck[] = [
      { status: "pass", message: "a" },
      { status: "fail", message: "b" },
    ];
    expect(buildValidationReport(checks).ok).toBe(false);
  });
});

describe("renderValidationReport", () => {
  it("prefixes each check with a status glyph and ends with a pass summary", () => {
    const out = renderValidationReport(
      "foo",
      buildValidationReport([{ status: "pass", message: "parses" }]),
    );
    expect(out).toContain("✓ parses");
    expect(out).toContain("foo: all structural checks passed");
  });

  it("ends with a failure summary when a check failed", () => {
    const out = renderValidationReport(
      "foo",
      buildValidationReport([{ status: "fail", message: "nope" }]),
    );
    expect(out).toContain("✗ nope");
    expect(out).toContain("foo: validation failed");
  });
});

// ── validateHelper (fixture-based) ───────────────────────────────

describe("validateHelper", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sycamore-cli-helpers-"));
    resetDefaultHelperScanCacheForTests();
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function writeHelper(
    slug: string,
    readme: string,
    files: Record<string, { body: string; mode?: number }> = {},
  ): string {
    const dir = join(rootDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), readme);
    for (const [name, { body, mode }] of Object.entries(files)) {
      const path = join(dir, name);
      writeFileSync(path, body);
      if (mode !== undefined) chmodSync(path, mode);
    }
    return dir;
  }

  it("passes a skill-shape helper with only a README", async () => {
    writeHelper("new-invoice", "---\ndescription: Draft an invoice\n---\n\nSteps...");
    const report = await validateHelper("new-invoice", rootDir);
    expect(report.ok).toBe(true);
    expect(report.checks.some((c) => /skill-shape/.test(c.message))).toBe(true);
  });

  it("passes a helper whose companion script carries the executable bit", async () => {
    writeHelper("webcam-photo", "---\ndescription: Take a photo\n---\n", {
      "webcam-photo": { body: "#!/bin/sh\necho hi\n", mode: 0o755 },
    });
    const report = await validateHelper("webcam-photo", rootDir);
    expect(report.ok).toBe(true);
    expect(report.checks.some((c) => c.status === "pass" && /\+x/.test(c.message))).toBe(true);
  });

  it("warns (does not fail) when a companion file lacks the executable bit", async () => {
    // The schema declares no entrypoint, so a missing +x may be a data asset
    // or an interpreter-run script — a hint, not a provable defect.
    writeHelper("password-gen", "---\ndescription: Make a password\n---\n", {
      "pwgen.sh": { body: "#!/bin/sh\necho pw\n", mode: 0o644 },
    });
    const report = await validateHelper("password-gen", rootDir);
    expect(report.ok).toBe(true);
    expect(report.checks.some((c) => c.status === "warn" && /not executable/.test(c.message))).toBe(
      true,
    );
  });

  it("warns about a dot-prefixed directory the scanner would ignore", async () => {
    writeHelper(".scratch", "---\ndescription: A scratch helper\n---\n");
    const report = await validateHelper(".scratch", rootDir);
    expect(report.ok).toBe(true);
    expect(report.checks.some((c) => c.status === "warn" && /dot-prefixed/.test(c.message))).toBe(
      true,
    );
  });

  it("warns about an unreadable companion instead of silently dropping it", async () => {
    const dir = writeHelper("broken-link", "---\ndescription: Has a dangling symlink\n---\n");
    symlinkSync(join(dir, "does-not-exist"), join(dir, "entrypoint"));
    const report = await validateHelper("broken-link", rootDir);
    // A dangling symlink surfaces as a warning, not a pass or a silent skip.
    expect(report.checks.some((c) => c.status === "warn" && /could not stat/.test(c.message))).toBe(
      true,
    );
  });

  it("warns when the declared name diverges from the directory slug", async () => {
    writeHelper("webcam", "---\ndescription: Take a photo\nname: take-photo\n---\n");
    const report = await validateHelper("webcam", rootDir);
    expect(report.ok).toBe(true);
    expect(
      report.checks.some(
        (c) => c.status === "warn" && /differs from directory slug/.test(c.message),
      ),
    ).toBe(true);
  });

  it("fails when the helper directory does not exist", async () => {
    const report = await validateHelper("ghost", rootDir);
    expect(report.ok).toBe(false);
    expect(
      report.checks.some((c) => c.status === "fail" && /no helper directory/.test(c.message)),
    ).toBe(true);
  });

  it("fails and reports the scanner's skip reason for an unparseable helper", async () => {
    writeHelper("broken", "---\nname: no-description-here\n---\n");
    const report = await validateHelper("broken", rootDir);
    expect(report.ok).toBe(false);
    expect(
      report.checks.some(
        (c) => c.status === "fail" && /scanner can't parse this helper/.test(c.message),
      ),
    ).toBe(true);
  });
});
