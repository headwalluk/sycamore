/**
 * The daydream timer (M50.1, periods M50.2).
 *
 * When the agent has been idle for a while and hasn't daydreamt recently, it
 * spends one program run on something non-urgent: reflecting on its notes,
 * checking the team's feed, working slowly through a backlog. Those programs
 * carry `schedule_kind = "daydream"` and no clock of their own.
 *
 * On a tick where it dispatched nothing, the scheduler calls
 * `checkDaydreamGates`, and if they're open, starts `runDaydream` as tracked
 * in-flight work (so the tick isn't held up by a long run). A daydream fires
 * only when all six gates pass (§14.3):
 *
 *   1. nothing is in flight anywhere;
 *   2. no human-triggered turn for the period's `idle_minutes`;
 *   3. at least the period's `min_gap_minutes` since the last daydream
 *      attempt, whichever period that attempt was in;
 *   4. fewer than `max_per_day` daydreams today (agent-local day);
 *   5. the agent-local time is inside one of the periods (M50.2, §15);
 *   6. no dream or housekeeping holds the memory lock.
 *
 * Then it runs ONE program: the least recently run active daydream program
 * that has work. A program whose skip rule says there's nothing to do records
 * a skipped run, costs nothing, and the next candidate is tried. If every
 * candidate skips, nothing counts towards the daily cap.
 *
 * The timer's state (the last attempt, today's count) is derived from
 * `program_runs.daydream`, so it survives a restart without its own table.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { runProgramOnce, type ExecutorDeps } from "../programs/executor.js";
import { parseProgramRow } from "../programs/queries.js";
import type { Program, ProgramRow } from "../programs/types.js";
import { hasBeenIdleFor } from "./idle.js";
import { findDaydreamPeriod, readLocalClock, type DaydreamPeriod } from "./window.js";

/** The `[daydream]` settings the timer needs (the typed `config.daydream`). */
export interface DaydreamSettings {
  enabled: boolean;
  /** One cap for the whole agent-local day, across every period. */
  maxPerDay: number;
  /** Non-overlapping periods, each with its own idle time and gap. Never empty. */
  periods: DaydreamPeriod[];
}

export interface DaydreamContext {
  db: Knex;
  settings: DaydreamSettings;
  /** IANA timezone of the agent-local clock (the host's). */
  timezone: string;
  /** Live: is any turn or scheduled work in flight right now? */
  isBusy: () => boolean;
  /** Live: does a dream or housekeeping pass hold the memory lock? */
  isMemoryLockHeld: () => boolean;
  /** How a chosen program is run: the same executor deps as a scheduled run. */
  executorDeps: ExecutorDeps;
}

/** Why a daydream didn't fire on this tick. Logged at debug. */
export const DAYDREAM_HOLD_REASONS = {
  DISABLED: "disabled",
  BUSY: "busy",
  OUTSIDE_WINDOW: "outside_window",
  MEMORY_LOCK_HELD: "memory_lock_held",
  TOO_SOON: "too_soon",
  DAILY_CAP_REACHED: "daily_cap_reached",
  NOT_IDLE: "not_idle",
} as const;

export type DaydreamHoldReason = (typeof DAYDREAM_HOLD_REASONS)[keyof typeof DAYDREAM_HOLD_REASONS];

/**
 * The gate check's answer. `period` is the window text of the period the
 * check ran in, when it got as far as finding one (for the debug hold log).
 */
export type DaydreamGate =
  { open: true; period: string } | { open: false; reason: DaydreamHoldReason; period?: string };

export interface DaydreamOutcome {
  /** The program that ran, or null when there were no candidates or all skipped. */
  ranProgramId: string | null;
  /** Programs skipped by their skip rule on the way, in the order tried. */
  skippedProgramIds: string[];
}

const MS_PER_MINUTE = 60_000;
/**
 * How far back to look when counting today's daydreams. Longer than any
 * agent-local day (a day can be 25 hours at a DST change, and the host's
 * offset can be up to 14 hours from UTC), so today's runs are always inside
 * it. The rows are then filtered to the agent-local date exactly.
 */
const TODAY_LOOKBACK_MS = 48 * 60 * MS_PER_MINUTE;
const SKIPPED_STATUS = "skipped";

interface DaydreamRunRow {
  started_at: string;
  status: string;
}

/** When the last daydream attempt started (ran or skipped), or null if never. */
export async function lastDaydreamAttemptAt(db: Knex): Promise<string | null> {
  const row = (await db("program_runs")
    .where("daydream", true)
    .orderBy("started_at", "desc")
    .first("started_at")) as { started_at: string } | undefined;
  return row?.started_at ?? null;
}

/** How many daydreams actually ran (not skipped) on the agent-local day of `nowIso`. */
export async function countDaydreamsToday(
  db: Knex,
  nowIso: string,
  timezone: string,
): Promise<number> {
  const since = new Date(Date.parse(nowIso) - TODAY_LOOKBACK_MS).toISOString();
  const rows = (await db("program_runs")
    .where("daydream", true)
    .where("started_at", ">=", since)
    .select("started_at", "status")) as DaydreamRunRow[];

  const today = readLocalClock(nowIso, timezone).dateKey;
  const ranToday = rows.filter((row) => {
    const isSkipped = row.status === SKIPPED_STATUS;
    const isToday = readLocalClock(row.started_at, timezone).dateKey === today;
    return !isSkipped && isToday;
  });
  return ranToday.length;
}

/**
 * Check the six gates, cheapest first (the in-memory checks before the DB
 * queries), and say whether a daydream may fire at `nowIso`.
 */
export async function checkDaydreamGates(
  ctx: DaydreamContext,
  nowIso: string,
): Promise<DaydreamGate> {
  const { db, settings, timezone } = ctx;
  if (!settings.enabled) return { open: false, reason: DAYDREAM_HOLD_REASONS.DISABLED };
  if (ctx.isBusy()) return { open: false, reason: DAYDREAM_HOLD_REASONS.BUSY };

  const { minuteOfDay } = readLocalClock(nowIso, timezone);
  const current = findDaydreamPeriod(settings.periods, minuteOfDay);
  if (current === null) {
    return { open: false, reason: DAYDREAM_HOLD_REASONS.OUTSIDE_WINDOW };
  }
  const period = current.windowText;
  if (ctx.isMemoryLockHeld()) {
    return { open: false, reason: DAYDREAM_HOLD_REASONS.MEMORY_LOCK_HELD, period };
  }

  // The gap runs from the last attempt in any period, so a boundary between
  // periods can't produce a burst (§15.3).
  const lastAttempt = await lastDaydreamAttemptAt(db);
  if (lastAttempt !== null) {
    const sinceLastMs = Date.parse(nowIso) - Date.parse(lastAttempt);
    const isTooSoon = sinceLastMs < current.minGapMinutes * MS_PER_MINUTE;
    if (isTooSoon) return { open: false, reason: DAYDREAM_HOLD_REASONS.TOO_SOON, period };
  }

  const ranToday = await countDaydreamsToday(db, nowIso, timezone);
  if (ranToday >= settings.maxPerDay) {
    return { open: false, reason: DAYDREAM_HOLD_REASONS.DAILY_CAP_REACHED, period };
  }

  const isIdle = await hasBeenIdleFor(db, current.idleMinutes, nowIso);
  if (!isIdle) return { open: false, reason: DAYDREAM_HOLD_REASONS.NOT_IDLE, period };

  return { open: true, period };
}

/**
 * Active daydream programs not currently running, least recently run first.
 * A program that has never run comes first; ties go to the oldest program.
 * Sorted in JS because SQL engines disagree on where NULLs sort.
 */
export async function listDaydreamCandidates(db: Knex): Promise<Program[]> {
  const rows = (await db("programs")
    .where("status", "active")
    .where("schedule_kind", "daydream")
    .whereNull("running_since")
    .select("*")) as ProgramRow[];

  const byLeastRecentlyRun = (a: ProgramRow, b: ProgramRow): number => {
    if (a.last_run_at !== b.last_run_at) {
      if (a.last_run_at === null) return -1;
      if (b.last_run_at === null) return 1;
      return a.last_run_at < b.last_run_at ? -1 : 1;
    }
    return a.created_at < b.created_at ? -1 : 1;
  };
  return [...rows].sort(byLeastRecentlyRun).map(parseProgramRow);
}

/**
 * Run one daydream: try the candidates least recently run first, and stop at
 * the first that actually runs. Skips cost nothing and don't use up the
 * daydream. Doesn't check the gates: call `checkDaydreamGates` first.
 */
export async function runDaydream(ctx: DaydreamContext): Promise<DaydreamOutcome> {
  const candidates = await listDaydreamCandidates(ctx.db);
  const skippedProgramIds: string[] = [];

  for (const program of candidates) {
    const result = await runProgramOnce(ctx.db, program, ctx.executorDeps, { daydream: true });
    if (result === "ran") {
      log.info("daydream: ran a program", {
        programId: program.id,
        name: program.name,
        skippedFirst: skippedProgramIds.length,
      });
      return { ranProgramId: program.id, skippedProgramIds };
    }
    skippedProgramIds.push(program.id);
  }

  if (candidates.length > 0) {
    log.info("daydream: every candidate skipped, nothing to do", {
      skipped: skippedProgramIds.length,
    });
  }
  return { ranProgramId: null, skippedProgramIds };
}
