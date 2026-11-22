/**
 * The `self_notes` housekeeping target (M50). Deterministic, no LLM.
 *
 * - Deletes consumed notes older than the retention window.
 * - Logs a summary of the last day: notes written, consumed and pending, and
 *   the busiest source conversations. How often each cap refused a note is
 *   in the `note_to_self` warn lines; together they show whether the caps
 *   in `[monologue]` are right.
 * - Warns when unread notes have waited too long, which means the monologue
 *   program isn't running or keeps failing.
 */

import type { Knex } from "knex";
import { MILLIS_PER_DAY, MILLIS_PER_HOUR } from "../constants.js";
import { log } from "../lib/log.js";
import {
  countStalePendingNotes,
  selfNoteStatsSince,
  sweepConsumedNotes,
  type SelfNoteStats,
} from "./notes.js";

/** How many source conversations the summary names. */
const TOP_SOURCES_IN_SUMMARY = 5;

export interface SelfNotesSweepOptions {
  /** Consumed notes older than this many days are deleted. */
  retentionDays: number;
  /** Unread notes older than this many hours are reported as stale. */
  staleAfterHours: number;
  /** Count what would be removed without deleting anything. */
  dryRun: boolean;
  /** Injectable clock; defaults to now. */
  now?: Date;
}

export interface SelfNotesSweepResult {
  /** Consumed notes past the retention window (eligible, or removed on a real run). */
  removed: number;
  /** Unread notes older than `staleAfterHours`. */
  stale: number;
  /** The last 24 hours. */
  lastDay: SelfNoteStats;
}

export async function sweepSelfNotes(
  db: Knex,
  opts: SelfNotesSweepOptions,
): Promise<SelfNotesSweepResult> {
  const nowMs = (opts.now ?? new Date()).getTime();
  const retentionCutoff = new Date(nowMs - opts.retentionDays * MILLIS_PER_DAY).toISOString();
  const staleCutoff = new Date(nowMs - opts.staleAfterHours * MILLIS_PER_HOUR).toISOString();
  const dayAgo = new Date(nowMs - MILLIS_PER_DAY).toISOString();

  let removed: number;
  if (opts.dryRun) {
    const row = (await db("self_notes")
      .whereNotNull("consumed_at")
      .andWhere("consumed_at", "<", retentionCutoff)
      .count({ n: "*" })
      .first()) as { n: number | string } | undefined;
    removed = Number(row?.n ?? 0);
  } else {
    removed = await sweepConsumedNotes(db, retentionCutoff);
  }

  const stale = await countStalePendingNotes(db, staleCutoff);
  const lastDay = await selfNoteStatsSince(db, dayAgo, TOP_SOURCES_IN_SUMMARY);

  log.info("self notes: daily summary", {
    written: lastDay.written,
    consumed: lastDay.consumed,
    pending: lastDay.pending,
    topSources: lastDay.topSources
      .map((source) => `${source.conversationId ?? "none"}:${source.notes}`)
      .join(","),
    removed,
    dryRun: opts.dryRun,
  });
  if (stale > 0) {
    log.warn("self notes: unread notes are going stale; is the monologue program running?", {
      stale,
      olderThanHours: opts.staleAfterHours,
    });
  }

  return { removed, stale, lastDay };
}
