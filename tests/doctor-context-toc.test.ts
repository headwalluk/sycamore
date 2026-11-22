import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureTocs, tocBudgetResults } from "../src/doctor/checks/context-toc.js";
import { CHECK_STATUS } from "../src/doctor/types.js";
import { buildContextTocBlocks } from "../src/lib/context-toc.js";
import { CHARS_PER_TOKEN } from "../src/memory/text-tokens.js";

const BUDGET = 100;
const FRONTMATTER = "---\ntitle: Notes\nsummary: everything I know\n---\n\n";

describe("context TOC budget check", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-doctor-toc-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A directory whose TOC.md body is exactly `tokens` estimated tokens, after frontmatter. */
  function dirWithTocOf(name: string, tokens: number): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "TOC.md"), FRONTMATTER + "x".repeat(tokens * CHARS_PER_TOKEN));
    return dir;
  }

  it("reports one ok line with the largest size when every TOC fits", () => {
    const docs = dirWithTocOf("docs", 60);
    const notes = dirWithTocOf("notes", 90);
    const tocs = measureTocs([
      { dir: docs, isBundled: true },
      { dir: notes, isBundled: false },
    ]);
    const results = tocBudgetResults(tocs, BUDGET, root);
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe(CHECK_STATUS.ok);
    expect(results[0].message).toContain("2 TOC file(s)");
    expect(results[0].message).toContain("largest about 90 tokens");
  });

  it("measures the body only, as the injector does, so frontmatter doesn't count", () => {
    const dir = dirWithTocOf("notes", BUDGET);
    const [toc] = measureTocs([{ dir, isBundled: false }]);
    expect(toc).toMatchObject({ kind: "measured", tokens: BUDGET });
  });

  it("warns about an operator TOC over budget and suggests trimming or a rounded-up budget", () => {
    const dir = dirWithTocOf("notes", 142);
    const results = tocBudgetResults(measureTocs([{ dir, isBundled: false }]), BUDGET, root);
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe(CHECK_STATUS.warn);
    expect(results[0].message).toBe(
      "~/notes/TOC.md is about 142 tokens, over the 100-token budget, so its end is cut off in every request",
    );
    expect(results[0].fix).toBe("trim it, or raise [context_toc] max_tokens_per_toc to 200");
  });

  it("names the bundled docs index as Sycamore's own and doesn't tell the operator to trim it", () => {
    const dir = dirWithTocOf("docs", 120);
    const [result] = tocBudgetResults(measureTocs([{ dir, isBundled: true }]), BUDGET, root);
    expect(result.status).toBe(CHECK_STATUS.warn);
    expect(result.message).toContain("Sycamore's own docs index");
    expect(result.fix).toContain("upgrade Sycamore");
    expect(result.fix).not.toContain("trim");
  });

  it("agrees with the injector about where the budget ends", () => {
    const atBudget = dirWithTocOf("at", BUDGET);
    const overBudget = dirWithTocOf("over", BUDGET + 1);
    const dirs = [
      { dir: atBudget, isBundled: false },
      { dir: overBudget, isBundled: false },
    ];
    const results = tocBudgetResults(measureTocs(dirs), BUDGET, root);
    const warned = results.filter((result) => result.status === CHECK_STATUS.warn);
    expect(warned).toHaveLength(1);
    expect(warned[0].message).toContain("~/over/TOC.md");

    const [atBlock, overBlock] = buildContextTocBlocks([atBudget, overBudget], BUDGET);
    expect(atBlock.text).not.toContain("truncated");
    expect(overBlock.text).toContain("truncated");
  });

  it("skips an operator directory with no TOC but says when the bundled index is missing", () => {
    const results = tocBudgetResults(
      measureTocs([
        { dir: join(root, "no-docs"), isBundled: true },
        { dir: join(root, "no-notes"), isBundled: false },
      ]),
      BUDGET,
      root,
    );
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe(CHECK_STATUS.info);
    expect(results[0].message).toContain("the daemon copies it there when it starts");
  });

  it("warns when a TOC can't be read", () => {
    const dir = dirWithTocOf("locked", 10);
    chmodSync(join(dir, "TOC.md"), 0o000);
    const results = tocBudgetResults(measureTocs([{ dir, isBundled: false }]), BUDGET, root);
    expect(results[0].status).toBe(CHECK_STATUS.warn);
    expect(results[0].message).toContain("can't read ~/locked/TOC.md");
  });
});
