/**
 * Flow C — Event / Handler request builder.
 *
 * Assembles a CanonicalRequest for event handlers and system crons:
 *   1. Memory tiers (SOUL.md + long-term, short-term optional) via the active strategy
 *   2. Handler runbook body as an additional system block
 *   3. A single synthetic trigger user message (no conversation history)
 *   4. Tool schemas from the handler's allowed_tools subset (or full enabled set)
 *   5. Resolved model alias → provider/model target
 *
 * Flow C is stateless — no conversation history is loaded. If a handler
 * needs to escalate or create work, it does so as output actions (tool
 * calls), not by pulling history into its input.
 */

import type { MemoryStrategy, MemoryBlock } from "../memory/types.js";
import type {
  CanonicalMessage,
  CanonicalRequest,
  CanonicalToolDef,
  ResolvedTarget,
  SystemBlock,
} from "../providers/types.js";
import { markLastToolForCache } from "../providers/cache-control.js";
import { appendHelperBlocks } from "../helpers/index.js";
import { appendDirectoryHintsBlock, type DirectoryHintInputs } from "../lib/directory-hints.js";
import { appendContextTocBlocks } from "../lib/context-toc.js";
import type { LoadedRunbook } from "./types.js";

// ── Types ────────────────────────────────────────────────────────

export interface HandlerRequestInput {
  /** The trigger rendered as a user message. */
  userMessage: CanonicalMessage;

  /** Resolved provider/model target. */
  target: ResolvedTarget;

  /** The loaded handler runbook. */
  runbook: LoadedRunbook;

  /**
   * Tool definitions available to this handler.
   * If the runbook specifies allowed_tools, this should be the filtered
   * subset. If not, this is the full enabled set.
   */
  tools: CanonicalToolDef[];

  /** Generation parameters. */
  maxTokens: number;
  temperature?: number;
  topP?: number;

  /**
   * Absolute path to the operator's helpers root (resolved from
   * `[directories].helpers`). Drives helper-block injection; absent
   * in tests that don't exercise the helpers layer. See M31.1.
   */
  helpersRoot?: string;
  /**
   * Conventional locations on this host (Projects, Documents, …) +
   * a pointer at `~/.sycamore/`. Same shape and semantics as the
   * chat-flow input. See `src/lib/directory-hints.ts`.
   */
  directoryHints?: DirectoryHintInputs;
  /**
   * Pre-assembled contact bio block for the principal whose context
   * the handler runs under (when applicable). Mirrors the Flow A /
   * Flow B injection. Optional. The Flow C dispatch executor itself
   * is M14.4-deferred, so this field reserves the input-shape now;
   * actual wiring lands when the executor does. M21 polish.
   */
  contactBio?: string;
}

// ── Helpers ──────────────────────────────────────────────────────

function memoryBlocksToSystem(blocks: MemoryBlock[]): SystemBlock[] {
  return blocks.map((b) => ({
    text: b.content,
    ...(b.cacheHint === "ephemeral" && { cacheControl: "ephemeral" as const }),
  }));
}

// ── Builder ──────────────────────────────────────────────────────

/**
 * Build a Flow C canonical request for an event handler or system cron.
 *
 * System blocks are assembled as:
 *   memory tiers (soul + long-term + optional short-term)
 *   + handler runbook body
 *
 * Messages are a single user message (the rendered trigger). No history.
 */
export async function buildHandlerRequest(
  input: HandlerRequestInput,
  memoryStrategy: MemoryStrategy,
): Promise<CanonicalRequest> {
  // 1. Assemble memory into system blocks.
  const memoryBlocks = await memoryStrategy.assembleContext({ flow: "handler" });
  const system = memoryBlocksToSystem(memoryBlocks);

  // 1a'. TOC context blocks (M45): per configured dir with a TOC.md, an
  //      awareness index the agent can file_read into. With the stable memory
  //      tiers (ephemeral-cached); no-op unless [context_toc].dirs is set.
  appendContextTocBlocks(system);

  // 1b. Contact bio block (M21 polish, 2026-04-25) — when caller
  //     supplies one. Sits between memory and helpers/runbook so
  //     stable principal context stays in the cacheable region.
  if (input.contactBio) {
    system.push({ text: input.contactBio });
  }

  // 1c. Helpers blocks (M31.1) — authoring guide + per-request
  //     "Available helpers" (when the operator has any), placed
  //     before the runbook body so stable cacheable context is
  //     front-loaded.
  await appendHelperBlocks(system, input.helpersRoot);
  appendDirectoryHintsBlock(system, input.directoryHints);

  // 2. Append the handler runbook as an additional system block.
  if (input.runbook.body.length > 0) {
    system.push({ text: input.runbook.body });
  }

  // 3. Single trigger message — no conversation history.
  const messages: CanonicalMessage[] = [input.userMessage];

  return {
    target: input.target,
    system,
    messages,
    tools: markLastToolForCache(input.tools),
    maxTokens: input.maxTokens,
    temperature: input.temperature,
    topP: input.topP,
  };
}
