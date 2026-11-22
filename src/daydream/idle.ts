/**
 * Idle tracking for the daydream timer (M50.1).
 *
 * The timer asks two questions:
 *
 *   1. Is anything in flight right now? That's a live, in-memory answer (the
 *      activity tracker's turn count plus the scheduler's own in-flight work),
 *      so the timer takes it as an injected function. See `timer.ts`.
 *   2. When did a human last talk to the agent? That's answered here, from the
 *      `turns` table, so it survives a restart: a daemon that restarts at
 *      10:00 still knows the last human turn was at 09:50.
 *
 * Only `human` turns count as activity. Program runs (including daydreams),
 * cron firings, task reports and inbound events are the agent working on its
 * own, not someone talking to it. If program runs counted, a busy program
 * schedule would keep the agent permanently "busy", and each daydream would
 * reset its own idle timer.
 */

import type { Knex } from "knex";

/** The `turns.trigger_kind` of a turn a person started (chat socket, HTTP). */
export const HUMAN_TRIGGER_KIND = "human";

const MS_PER_MINUTE = 60_000;

interface LatestHumanTurnRow {
  created_at: string;
  completed_at: string | null;
}

/**
 * When the agent last had a human conversation, as an ISO timestamp: the end
 * of the most recent human-triggered turn, or its start if it hasn't finished.
 * `null` when no human has ever talked to this agent.
 */
export async function lastHumanActivityAt(db: Knex): Promise<string | null> {
  const row = (await db("turns")
    .where("trigger_kind", HUMAN_TRIGGER_KIND)
    .orderBy("created_at", "desc")
    .first("created_at", "completed_at")) as LatestHumanTurnRow | undefined;
  if (!row) return null;
  return row.completed_at ?? row.created_at;
}

/**
 * Whether the agent has been free of human conversation for at least
 * `idleMinutes` at `nowIso`. An agent nobody has ever talked to counts as idle.
 */
export async function hasBeenIdleFor(
  db: Knex,
  idleMinutes: number,
  nowIso: string,
): Promise<boolean> {
  const lastActivity = await lastHumanActivityAt(db);
  if (lastActivity === null) return true;

  const idleMs = Date.parse(nowIso) - Date.parse(lastActivity);
  const requiredMs = idleMinutes * MS_PER_MINUTE;
  return idleMs >= requiredMs;
}
