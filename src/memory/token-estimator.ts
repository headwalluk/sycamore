/**
 * Conversation token estimator.
 *
 * Estimates the size of a conversation's messages[] array in tokens,
 * without needing a tokeniser. Uses the chars ÷ 4 heuristic which
 * is accurate enough for threshold decisions.
 *
 * Used by the consolidation trigger to decide when a conversation
 * has grown large enough to need compression.
 */

import type { Knex } from "knex";
import { renderImagePlaceholder, stringifyToolResultContent } from "../providers/content-blocks.js";
import type { ContentBlock } from "../providers/types.js";
import { CHARS_PER_TOKEN, estimateTokens } from "./text-tokens.js";

export { estimateTokens };

/**
 * Estimate the token count of a content block array (as stored in the DB).
 */
function estimateBlockTokens(blocks: ContentBlock[]): number {
  let chars = 0;
  for (const block of blocks) {
    if (block.type === "text") {
      chars += block.text.length;
    } else if (block.type === "tool_use") {
      chars += block.name.length + JSON.stringify(block.input).length;
    } else if (block.type === "tool_result") {
      // Array form (images) sizes as text-with-placeholders, matching
      // the compression layer's view of the same block.
      chars += stringifyToolResultContent(block.content).length;
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Result of estimating a conversation's token usage.
 */
export interface ConversationTokenEstimate {
  /** Total estimated tokens across all unconsolidated turns. */
  totalTokens: number;
  /** Number of turns included in the estimate. */
  turnCount: number;
  /** Per-turn breakdown: sequence → estimated tokens. */
  perTurn: Array<{ sequence: number; tokens: number }>;
}

/**
 * Estimate the token count of a conversation's messages[] array.
 *
 * Only counts completed turns after the given watermark sequence.
 * This is the same set of turns that loadConversationHistory() would
 * load into messages[].
 *
 * @param db — database connection
 * @param conversationId — the conversation to estimate
 * @param afterSequence — only count turns with sequence > this (0 = all turns)
 */
export async function estimateConversationTokens(
  db: Knex,
  conversationId: string,
  afterSequence: number = 0,
): Promise<ConversationTokenEstimate> {
  const turns = await db("turns")
    .where("conversation_id", conversationId)
    .where("sequence", ">", afterSequence)
    .whereNotNull("completed_at")
    .orderBy("sequence", "asc")
    .select(
      "sequence",
      "trigger",
      "assistant_blocks",
      "tool_results",
      "trigger_summary",
      "assistant_blocks_summary",
      "tool_results_summary",
    );

  let totalTokens = 0;
  const perTurn: Array<{ sequence: number; tokens: number }> = [];

  for (const turn of turns) {
    let turnTokens = 0;

    // Shadow summaries, when present, are what actually goes on the wire —
    // so that's what we count. Matches loadConversationHistory's fallback.
    const triggerSummary = turn.trigger_summary as string | null;
    const assistantSummary = turn.assistant_blocks_summary as string | null;
    const toolResultsSummary = turn.tool_results_summary as string | null;

    if (triggerSummary !== null) {
      turnTokens += estimateTokens(triggerSummary);
    } else {
      const trigger = JSON.parse(turn.trigger as string) as {
        text?: string;
        prompt?: string;
        contentBlocks?: ContentBlock[];
        fileNote?: string;
        formNote?: string;
      };
      if (trigger.text) {
        turnTokens += estimateTokens(trigger.text);
      }
      // M55: the waiting-file note is replayed with the message.
      if (trigger.fileNote) {
        turnTokens += estimateTokens(trigger.fileNote);
      }
      // Input forms: the form note is replayed with the message, like the file note.
      if (trigger.formNote) {
        turnTokens += estimateTokens(trigger.formNote);
      }
      // A program trigger's prompt (M50: the inner monologue's prompt plus
      // its notes) is replayed in a monologue's history, so it counts.
      if (trigger.prompt) {
        turnTokens += estimateTokens(trigger.prompt);
      }
      // M33.8b: image attachments on a human trigger contribute their
      // placeholder-text token cost — matches the compression code's
      // convention (compression.ts:blocksTokens), not the wire-format
      // bytes. Layer 1 (Anthropic prompt caching) absorbs the real
      // wire cost; this estimate is for the "is the conversation big
      // enough to trigger consolidation?" decision.
      if (trigger.contentBlocks) {
        for (const block of trigger.contentBlocks) {
          if (block.type === "image") {
            turnTokens += estimateTokens(renderImagePlaceholder(block));
          }
        }
      }
    }

    if (assistantSummary !== null) {
      turnTokens += estimateTokens(assistantSummary);
    } else {
      const assistantBlocks = JSON.parse(turn.assistant_blocks as string) as ContentBlock[];
      turnTokens += estimateBlockTokens(assistantBlocks);
    }

    if (toolResultsSummary !== null) {
      turnTokens += estimateTokens(toolResultsSummary);
    } else {
      const toolResults = JSON.parse(turn.tool_results as string) as ContentBlock[];
      turnTokens += estimateBlockTokens(toolResults);
    }

    totalTokens += turnTokens;
    perTurn.push({ sequence: turn.sequence as number, tokens: turnTokens });
  }

  return { totalTokens, turnCount: perTurn.length, perTurn };
}
