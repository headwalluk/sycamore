/**
 * Shared post-turn maintenance pipeline.
 *
 * After every Flow A turn completes — whether dispatched via the chat
 * socket, the HTTP chat route, or the scheduler's trigger runner —
 * three background jobs run:
 *
 *   1. Compression sweep: summarise oversized fields on prior turns
 *      in this conversation.
 *   2. Auto-title: once the opening N turns are stable, generate a
 *      concise title from the opening exchange. Runs before
 *      consolidation so it sees raw turns rather than summaries.
 *   3. Consolidate-if-needed: if the conversation has grown past the
 *      configured token threshold, consolidate the oldest turns into
 *      the short-term memory tier.
 *
 * Historically this chain was duplicated in the chat socket. The
 * scheduler's trigger runner (which dispatches every gateway and
 * event turn) didn't run it at all — M27.5 lifts it here so
 * every chat surface inherits the same post-turn treatment.
 *
 * The pipeline is fire-and-forget by design: the caller invokes it
 * without awaiting so the user isn't blocked on summarisation work.
 * Errors bubble out to the caller's `.catch()`; we log warnings
 * around the title step locally so a flaky rename doesn't abort the
 * consolidation step that follows.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import type { AliasMap } from "../providers/aliases.js";
import type { ModelCatalogue } from "../providers/catalogue.js";
import type { MemoryStrategy } from "../memory/types.js";
import { compressionSweep, type CompressionSweepConfig } from "./compression-sweep.js";
import { maybeRenameConversation, type AutoTitleConfig } from "./auto-title.js";
import { consolidateIfNeeded, type ConsolidationConfig } from "../memory/consolidation-executor.js";
import { resolveConsolidationThreshold } from "../memory/threshold-resolver.js";

export interface PostTurnMaintenanceContext {
  db: Knex;
  memoryStrategy: MemoryStrategy;
  aliases: AliasMap;
  strategyName: string;
  shortTermDir: string;
  compressionSweepConfig: CompressionSweepConfig;
  consolidationConfig: ConsolidationConfig;
  autoTitleConfig: AutoTitleConfig;
  /**
   * Catalogue handle used by M28.6 to resolve context-relative
   * consolidation thresholds per conversation. Optional — when absent
   * the resolver falls back to `consolidationConfig.thresholdTokens`.
   * Wired through from `initModelCatalogue` in app.ts.
   */
  catalogue?: ModelCatalogue;
}

export interface PostTurnMaintenanceCallbacks {
  /**
   * Invoked when the auto-title hook has changed the conversation's
   * title. The chat socket uses this to push a `conversation_renamed`
   * event down to the connected client; the scheduler's trigger
   * runner doesn't need one today. Optional — omit when the caller
   * has no channel to notify.
   */
  onTitleChanged?: (conversationId: string, newTitle: string) => void;
}

/**
 * Run the three background-maintenance steps for a completed turn.
 * Callers typically kick this off without awaiting and attach a
 * top-level `.catch()` to surface unexpected failures:
 *
 *   void runPostTurnMaintenance(ctx, convId, callbacks).catch((err) => {
 *     log.error("post-turn maintenance failed", { conversationId: convId, error: err });
 *   });
 */
export async function runPostTurnMaintenance(
  ctx: PostTurnMaintenanceContext,
  conversationId: string,
  callbacks: PostTurnMaintenanceCallbacks = {},
): Promise<void> {
  await compressionSweep(
    { db: ctx.db, strategy: ctx.memoryStrategy },
    ctx.compressionSweepConfig,
    conversationId,
  );

  try {
    const priorTitle = await readConversationTitle(ctx.db, conversationId);
    await maybeRenameConversation(
      { db: ctx.db, aliases: ctx.aliases },
      ctx.autoTitleConfig,
      conversationId,
    );
    const newTitle = await readConversationTitle(ctx.db, conversationId);
    if (newTitle !== null && newTitle !== priorTitle) {
      callbacks.onTitleChanged?.(conversationId, newTitle);
    }
  } catch (err) {
    log.warn("auto-title hook failed", { conversationId, error: err });
  }

  const thresholdTokens = await resolveConsolidationThreshold(
    ctx.db,
    conversationId,
    ctx.aliases,
    ctx.catalogue,
    ctx.consolidationConfig,
  );
  await consolidateIfNeeded(
    {
      db: ctx.db,
      aliases: ctx.aliases,
      shortTermDir: ctx.shortTermDir,
      strategyName: ctx.strategyName,
    },
    { ...ctx.consolidationConfig, thresholdTokens },
    conversationId,
  );
}

async function readConversationTitle(db: Knex, conversationId: string): Promise<string | null> {
  const row = await db("conversations").where("id", conversationId).first("title");
  return (row?.title as string | null) ?? null;
}
