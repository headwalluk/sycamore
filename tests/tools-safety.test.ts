/**
 * Tests for the per-tool safety resolver.
 *
 * The resolver reads two files per tool — the in-tree default at
 * `<defaultsRoot>/<kebab-name>/safety.md` and an optional operator
 * override at `<overridesRoot>/<snake_name>.md` — and returns a
 * concatenated fragment. The registry attaches this fragment to the
 * tool's description when producing the canonical schema.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildToolSafetyResolver, attachSafetyFragment } from "../src/tools/safety.js";

describe("buildToolSafetyResolver", () => {
  let root: string;
  let defaultsRoot: string;
  let overridesRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-safety-"));
    defaultsRoot = join(root, "src-tools");
    overridesRoot = join(root, "overrides");
    mkdirSync(defaultsRoot, { recursive: true });
    mkdirSync(overridesRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("returns null when neither default nor override exists", () => {
    const resolve = buildToolSafetyResolver({ defaultsRoot, overridesRoot });
    expect(resolve("shell_exec")).toBeNull();
  });

  it("returns the in-tree default when only that exists", () => {
    mkdirSync(join(defaultsRoot, "shell-exec"));
    writeFileSync(
      join(defaultsRoot, "shell-exec", "safety.md"),
      "# Safety\nRe-read before rm -rf.",
    );

    const resolve = buildToolSafetyResolver({ defaultsRoot, overridesRoot });
    expect(resolve("shell_exec")).toBe("# Safety\nRe-read before rm -rf.");
  });

  it("appends an operator override under an 'Operator additions' heading", () => {
    mkdirSync(join(defaultsRoot, "shell-exec"));
    writeFileSync(join(defaultsRoot, "shell-exec", "safety.md"), "# Safety\nDefault rule.");
    writeFileSync(join(overridesRoot, "shell_exec.md"), "Always use trash-put instead of rm.");

    const resolve = buildToolSafetyResolver({ defaultsRoot, overridesRoot });
    const fragment = resolve("shell_exec");

    expect(fragment).toContain("Default rule.");
    expect(fragment).toContain("## Operator additions");
    expect(fragment).toContain("Always use trash-put instead of rm.");
    // Ordering: default first, then override under the heading.
    expect(fragment!.indexOf("Default rule.")).toBeLessThan(
      fragment!.indexOf("## Operator additions"),
    );
  });

  it("returns just the override when no in-tree default exists", () => {
    writeFileSync(join(overridesRoot, "shell_exec.md"), "Custom operator rules.");

    const resolve = buildToolSafetyResolver({ defaultsRoot, overridesRoot });
    const fragment = resolve("shell_exec");

    expect(fragment).toBe("Custom operator rules.");
    expect(fragment).not.toContain("Operator additions");
  });

  it("converts snake_case tool names to kebab-case folders for defaults", () => {
    mkdirSync(join(defaultsRoot, "file-write"));
    writeFileSync(join(defaultsRoot, "file-write", "safety.md"), "# file_write rules");

    const resolve = buildToolSafetyResolver({ defaultsRoot, overridesRoot });
    expect(resolve("file_write")).toBe("# file_write rules");
  });

  it("keeps the override path snake_case (no folder conversion)", () => {
    writeFileSync(join(overridesRoot, "file_write.md"), "Operator rule.");

    const resolve = buildToolSafetyResolver({ defaultsRoot, overridesRoot });
    expect(resolve("file_write")).toBe("Operator rule.");
  });

  it("returns null when both files exist but are empty/whitespace-only", () => {
    mkdirSync(join(defaultsRoot, "shell-exec"));
    writeFileSync(join(defaultsRoot, "shell-exec", "safety.md"), "   \n\n  ");
    writeFileSync(join(overridesRoot, "shell_exec.md"), "\n");

    const resolve = buildToolSafetyResolver({ defaultsRoot, overridesRoot });
    expect(resolve("shell_exec")).toBeNull();
  });

  it("trims trailing whitespace from each file before concatenating", () => {
    mkdirSync(join(defaultsRoot, "shell-exec"));
    writeFileSync(join(defaultsRoot, "shell-exec", "safety.md"), "# Default\nContent.\n\n\n");
    writeFileSync(join(overridesRoot, "shell_exec.md"), "\n\nOverride.\n");

    const resolve = buildToolSafetyResolver({ defaultsRoot, overridesRoot });
    const fragment = resolve("shell_exec");

    expect(fragment).not.toMatch(/\n\n\n/);
    expect(fragment).toContain("Content.");
    expect(fragment).toContain("Override.");
  });
});

describe("attachSafetyFragment", () => {
  it("returns the description unchanged when fragment is null", () => {
    expect(attachSafetyFragment("Tool description.", null)).toBe("Tool description.");
  });

  it("appends the fragment with a horizontal-rule separator", () => {
    const result = attachSafetyFragment("Tool description.", "# Safety\nPause.");
    expect(result).toBe("Tool description.\n\n---\n\n# Safety\nPause.");
  });
});
