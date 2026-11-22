/**
 * Context TOCs: whether each `TOC.md` injected into every request fits the
 * per-TOC token budget. One that doesn't is truncated in every request, and
 * the only other sign is a `context_toc` warning per request in the log.
 *
 * Measures the same directories the request builders inject (the bundled
 * docs first, then `[context_toc] dirs`), with the same frontmatter split
 * and token estimate, so doctor and the daemon agree on what's over.
 * The bundled docs are the copy synced at the daemon's last start.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { splitFrontmatter } from "../../catalog/frontmatter-split.js";
import { CONTEXT_TOC_DEFAULTS } from "../../constants.js";
import { expandPath } from "../../directories.js";
import { estimateTokens } from "../../memory/text-tokens.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

/** Suggested budgets are rounded up to this. */
const BUDGET_SUGGESTION_STEP = 100;

export type MeasuredToc =
  | { kind: "measured"; path: string; isBundled: boolean; tokens: number }
  | { kind: "missing"; path: string; isBundled: boolean }
  | { kind: "unreadable"; path: string; isBundled: boolean; error: string };

export interface TocDir {
  dir: string;
  isBundled: boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tilde(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Read and measure each directory's `TOC.md`, as the request builders would see it. */
export function measureTocs(dirs: readonly TocDir[]): MeasuredToc[] {
  const measured: MeasuredToc[] = [];
  for (const { dir, isBundled } of dirs) {
    const path = join(dir, CONTEXT_TOC_DEFAULTS.FILENAME);
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch (err) {
      const isMissing = (err as NodeJS.ErrnoException).code === "ENOENT";
      if (isMissing) {
        measured.push({ kind: "missing", path, isBundled });
        continue;
      }
      measured.push({ kind: "unreadable", path, isBundled, error: errorMessage(err) });
      continue;
    }
    if (raw.trim().length === 0) continue;
    const tokens = estimateTokens(splitFrontmatter(raw).body);
    measured.push({ kind: "measured", path, isBundled, tokens });
  }
  return measured;
}

export function tocBudgetResults(
  tocs: readonly MeasuredToc[],
  maxTokens: number,
  home: string,
): CheckResult[] {
  const results: CheckResult[] = [];
  const withinBudget: number[] = [];

  for (const toc of tocs) {
    const shown = tilde(toc.path, home);
    if (toc.kind === "missing") {
      // An operator directory without a TOC is simply un-indexed.
      if (!toc.isBundled) continue;
      results.push({
        status: CHECK_STATUS.info,
        message: `there's no bundled docs index at ${shown} yet; the daemon copies it there when it starts`,
      });
      continue;
    }
    if (toc.kind === "unreadable") {
      results.push({
        status: CHECK_STATUS.warn,
        message: `can't read ${shown}, so it's left out of every request: ${toc.error}`,
      });
      continue;
    }
    if (toc.tokens <= maxTokens) {
      withinBudget.push(toc.tokens);
      continue;
    }

    const suggestedBudget = Math.ceil(toc.tokens / BUDGET_SUGGESTION_STEP) * BUDGET_SUGGESTION_STEP;
    const raise = `raise [context_toc] max_tokens_per_toc to ${suggestedBudget}`;
    const what = toc.isBundled ? `${shown} (Sycamore's own docs index)` : shown;
    results.push({
      status: CHECK_STATUS.warn,
      message: `${what} is about ${toc.tokens} tokens, over the ${maxTokens}-token budget, so its end is cut off in every request`,
      fix: toc.isBundled
        ? `upgrade Sycamore when a fix ships; until then, ${raise}`
        : `trim it, or ${raise}`,
    });
  }

  if (withinBudget.length > 0) {
    const largest = Math.max(...withinBudget);
    results.unshift({
      status: CHECK_STATUS.ok,
      message: `${withinBudget.length} TOC file(s) within the ${maxTokens}-token budget (largest about ${largest} tokens)`,
    });
  }
  if (results.length === 0) {
    results.push({ status: CHECK_STATUS.ok, message: "no TOC files to inject" });
  }
  return results;
}

export const contextTocGroup: CheckGroup = {
  name: "Context TOCs",
  run: (ctx: DoctorContext) => {
    const parsed = ctx.toml.parsed;
    if (!parsed)
      return [{ status: CHECK_STATUS.skipped, message: "skipped: the config didn't load" }];

    const docsDir = ctx.dirs.docs;
    const operatorDirs = (parsed.context_toc.dirs ?? [])
      .map((dir) => expandPath(dir, ctx.home))
      .filter((dir) => dir !== docsDir);
    const dirs: TocDir[] = [
      { dir: docsDir, isBundled: true },
      ...operatorDirs.map((dir) => ({ dir, isBundled: false })),
    ];
    const maxTokens =
      parsed.context_toc.max_tokens_per_toc ?? CONTEXT_TOC_DEFAULTS.MAX_TOKENS_PER_TOC;
    return tocBudgetResults(measureTocs(dirs), maxTokens, ctx.home);
  },
};
