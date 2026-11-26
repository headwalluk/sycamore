/**
 * Fold idle open conversations into short-term memory ahead of a dream, so a thread nobody
 * returned to (or whose background fold after `new` failed) still reaches memory. Only
 * human-facing conversations, idle long enough not to be mid-use, newest first and capped per
 * dream, so the first dream on an old node doesn't fold every thread it has ever had at once.
 */

import { log } from "../lib/log.js";
import { CONVERSATION_ORIGIN } from "../chat/turn-manager.js";
import {
  finalizeConversation,
  hasUnconsolidatedTurns,
  type ConsolidationConfig,
  type ConsolidationDeps,
} from "./consolidation-executor.js";

/** A conversation untouched for this long is folded; a shorter gap may be a chat still going. */
export const IDLE_FOLD_AFTER_MINUTES = 60;

/** Most conversations folded in one dream; the rest wait for the next. */
export const IDLE_FOLD_MAX_CONVERSATIONS = 20;

const MS_PER_MINUTE = 60_000;

/** Where people talk to the agent. Programs, events and the monologue are left alone. */
const HUMAN_ORIGINS = [
  CONVERSATION_ORIGIN.socket,
  CONVERSATION_ORIGIN.http,
  CONVERSATION_ORIGIN.whatsapp,
];

export interface IdleFoldResult {
  folded: number;
  failed: number;
  /** Idle conversations with a tail left for the next dream by the cap. */
  deferred: number;
}

/** Fold the tails of idle open conversations. A failed fold is logged and retried next dream. */
export async function foldIdleConversations(
  deps: ConsolidationDeps,
  config: ConsolidationConfig,
  now: Date = new Date(),
): Promise<IdleFoldResult> {
  const idleSince = new Date(now.getTime() - IDLE_FOLD_AFTER_MINUTES * MS_PER_MINUTE);
  const rows = (await deps
    .db("conversations")
    .where("status", "active")
    .whereIn("origin", HUMAN_ORIGINS)
    .where("updated_at", "<", idleSince.toISOString())
    .orderBy("updated_at", "desc")
    .select("id")) as { id: string }[];

  const withTails: string[] = [];
  for (const row of rows) {
    if (await hasUnconsolidatedTurns(deps.db, deps.strategyName, row.id)) {
      withTails.push(row.id);
    }
  }

  const result: IdleFoldResult = { folded: 0, failed: 0, deferred: 0 };
  const toFold = withTails.slice(0, IDLE_FOLD_MAX_CONVERSATIONS);
  result.deferred = withTails.length - toFold.length;
  for (const conversationId of toFold) {
    const fold = await finalizeConversation(deps, config, conversationId);
    if (fold.consolidated) {
      result.folded++;
    } else {
      result.failed++;
    }
  }

  if (withTails.length > 0) {
    log.info("dream: folded idle conversations", { ...result });
  }
  return result;
}
