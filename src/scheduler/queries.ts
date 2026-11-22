/**
 * Scheduler due-work queries.
 *
 * Pure query functions that the scheduler's tick calls to find
 * candidates for dispatch. Each query respects the per-consumer
 * candidate budget to avoid loading thousands of rows.
 */

import type { Knex } from "knex";
import type { TriggerQueueRow } from "./types.js";

/**
 * Find pending triggers whose not_before has passed.
 * Ordered by enqueued_at (FIFO within the ready set).
 */
export async function queryPendingTriggers(
  db: Knex,
  now: string,
  limit: number,
): Promise<TriggerQueueRow[]> {
  return db("trigger_queue")
    .where("status", "pending")
    .where("not_before", "<=", now)
    .orderBy("enqueued_at", "asc")
    .limit(limit) as Promise<TriggerQueueRow[]>;
}

/**
 * Check whether a conversation has an in-flight turn.
 * Used to enforce per-conversation serialization: only one
 * turn at a time per conversation.
 */
export async function hasInflightTurn(db: Knex, conversationId: string): Promise<boolean> {
  const row = await db("turns")
    .where("conversation_id", conversationId)
    .whereNull("completed_at")
    .first();
  return row !== undefined;
}
