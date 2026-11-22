/**
 * Close (finalise) one named conversation, with a choice of what happens
 * to its unconsolidated tail: fold it into short-term memory, or discard
 * it so it never reaches memory at all.
 *
 * Shared by the chat socket's `finalize` message and the admin CLI's
 * `sycamore conversation close`. Unlike `/new`, which finalises "the most
 * recent active conversation" and shrugs off a failed drain, this names
 * its conversation and fails loudly: a fold that was attempted and didn't
 * land throws, and the conversation stays open so the operator can retry.
 */

import {
  discardConversationTail,
  finalizeConversation,
  hasUnconsolidatedTurns,
  type ConsolidationConfig,
  type ConsolidationDeps,
} from "../memory/consolidation-executor.js";
import { log } from "../lib/log.js";

/** What happens to a conversation's unconsolidated tail when it closes. */
export const CLOSE_MEMORY_MODE = {
  /** Drain the tail into short-term memory (the default, same as `/new`). */
  fold: "fold",
  /** Move the watermark past the tail so it never reaches memory. */
  discard: "discard",
} as const;

export type CloseMemoryMode = (typeof CLOSE_MEMORY_MODE)[keyof typeof CLOSE_MEMORY_MODE];

const FINALIZED_STATUS = "finalized";

export interface CloseConversationOptions {
  memory: CloseMemoryMode;
  /**
   * Fired just before the multi-second fold LLM call, only when there is
   * a tail to fold. The socket uses it to send `finalizing`.
   */
  onFolding?: (conversationId: string) => void;
}

export interface CloseConversationResult {
  conversationId: string;
  conversationTitle: string | null;
  memory: CloseMemoryMode;
  /** Turns drained into short-term memory. Zero when discarding. */
  turnsFolded: number;
  /** Turns kept out of memory. Zero when folding. */
  turnsDiscarded: number;
  /** Path of the short-term file the fold wrote, if it wrote one. */
  shortTermFile: string | null;
  /** True when the conversation was already finalised before this call. */
  wasAlreadyFinalized: boolean;
}

/**
 * Deal with the conversation's tail as `options.memory` says, then mark
 * it finalised. An already-finalised conversation still has its tail
 * dealt with (a `/new` whose drain failed can leave one behind), so a
 * repeat call is a harmless no-op rather than an error.
 *
 * Throws if the conversation doesn't exist or a fold fails. The caller
 * is responsible for ownership checks.
 */
export async function closeConversation(
  deps: ConsolidationDeps,
  consolidationConfig: ConsolidationConfig,
  conversationId: string,
  options: CloseConversationOptions,
): Promise<CloseConversationResult> {
  const row = (await deps
    .db("conversations")
    .where("id", conversationId)
    .first("title", "status")) as { title: string | null; status: string } | undefined;
  if (!row) {
    throw new Error(`Conversation ${conversationId} not found`);
  }

  const wasAlreadyFinalized = row.status === FINALIZED_STATUS;
  let turnsFolded = 0;
  let turnsDiscarded = 0;
  let shortTermFile: string | null = null;

  if (options.memory === CLOSE_MEMORY_MODE.discard) {
    const discard = await discardConversationTail(deps.db, deps.strategyName, conversationId);
    turnsDiscarded = discard.turnsDiscarded;
  } else {
    const hasTail = await hasUnconsolidatedTurns(deps.db, deps.strategyName, conversationId);
    if (hasTail) {
      options.onFolding?.(conversationId);
      const fold = await finalizeConversation(deps, consolidationConfig, conversationId);
      // finalizeConversation logs and returns on failure, so an unfolded
      // tail here means the LLM call didn't land. Leave the conversation
      // open: closing it would hide turns that are in neither place.
      if (!fold.consolidated) {
        throw new Error(
          "Folding the conversation into memory failed, so it was left open. " +
            "See the server log for the underlying error, then try again.",
        );
      }
      turnsFolded = fold.turnsConsolidated;
      shortTermFile = fold.shortTermFile;
    }
  }

  if (!wasAlreadyFinalized) {
    await deps
      .db("conversations")
      .where("id", conversationId)
      .update({ status: FINALIZED_STATUS, updated_at: new Date().toISOString() });
  }

  log.info("conversation closed", {
    conversationId,
    memory: options.memory,
    turnsFolded,
    turnsDiscarded,
    wasAlreadyFinalized,
  });

  return {
    conversationId,
    conversationTitle: row.title,
    memory: options.memory,
    turnsFolded,
    turnsDiscarded,
    shortTermFile,
    wasAlreadyFinalized,
  };
}
