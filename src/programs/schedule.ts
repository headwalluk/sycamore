/**
 * Program scheduling math (M46.1) — pure, no I/O.
 *
 * Given a program's schedule and the time its just-finished run completed,
 * compute when it should next run. Finish-to-start for intervals (so two runs
 * can never overlap); next wall-clock match for crons (reusing the existing
 * cron-next util, so an overrun naturally skips the missed fire); null for a
 * one-shot (it fires once, then terminates); null for a daydream program,
 * which the daydream timer picks when the agent is idle (M50.1).
 */

import { computeNextFireTime } from "./cron-expression.js";
import type { ProgramSchedule } from "./types.js";

/** Add `seconds` to an ISO timestamp, returning an ISO timestamp. */
export function addSeconds(fromIso: string, seconds: number): string {
  return new Date(new Date(fromIso).getTime() + seconds * 1000).toISOString();
}

/**
 * The next run time for a program whose run finished at `finishedAtIso`.
 * Returns `null` when there is no scheduled next run (`once`, `daydream`).
 */
export function computeNextRunAt(schedule: ProgramSchedule, finishedAtIso: string): string | null {
  switch (schedule.kind) {
    case "interval":
      return addSeconds(finishedAtIso, schedule.intervalSeconds);
    case "cron":
      // Next wall-clock match strictly after we finished — so a run that
      // overruns its next scheduled fire simply skips it (single-flight).
      return computeNextFireTime(schedule.cronExpression, schedule.timezone, finishedAtIso)
        .nextFireAt;
    case "once":
    case "daydream":
      return null;
  }
}
