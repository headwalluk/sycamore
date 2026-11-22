/**
 * Helpers layer — public module surface.
 *
 * `scanHelpers(helpersRoot)` returns the currently-discoverable
 * helpers; `renderAuthoringGuideBlock()` and
 * `renderAvailableHelpersBlock(helpers)` produce the two system
 * blocks the flow request-builders append to every LLM request.
 *
 * `appendHelperBlocks(system, helpersRoot)` is the integration
 * convenience the three flow request-builders call: it always
 * appends the static authoring-guide block, and additionally
 * appends the dynamic "available helpers" block when the scan
 * finds ≥1 helper. Callers that don't want helper plumbing (tests,
 * future non-LLM flows) simply pass `undefined` for the root and
 * get the authoring-guide-only shape.
 *
 * Internals (`parse.ts`, concrete types) are importable directly by
 * tests but not re-exported beyond what's needed here.
 */

import type { SystemBlock } from "../providers/types.js";
import { scanHelpers } from "./scan.js";
import { renderAuthoringGuideBlock, renderAvailableHelpersBlock } from "./render.js";

export { scanHelpers, tryResolveHelper } from "./scan.js";
export type { ResolveOutcome } from "./scan.js";
export { renderAuthoringGuideBlock, renderAvailableHelpersBlock } from "./render.js";
export type {
  Helper,
  HelperFrontmatter,
  HelperMetadataFile,
  ScanResult,
  SkippedHelper,
  ParseFailureReason,
} from "./types.js";

/**
 * Append the two helper system blocks to a flow's `system[]` array.
 *
 * - Authoring guide: always appended (teaches the agent the helpers
 *   file-system shape regardless of whether any helpers are on disk).
 * - Available helpers: scanned from `helpersRoot` and appended when
 *   ≥1 helper resolves. Skipped entirely when `helpersRoot` is
 *   undefined (e.g. in tests that don't want helper plumbing).
 *
 * Mutates `system` in place — matches the `.push()` style the flow
 * builders already use for bio / locale / handler-runbook blocks.
 */
export async function appendHelperBlocks(
  system: SystemBlock[],
  helpersRoot: string | undefined,
): Promise<void> {
  system.push(renderAuthoringGuideBlock());
  if (!helpersRoot) return;
  const { helpers } = await scanHelpers(helpersRoot);
  const block = renderAvailableHelpersBlock(helpers);
  if (block) system.push(block);
}
