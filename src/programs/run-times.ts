/**
 * How a program's next run reads to people and the model (M58).
 *
 * A past `next_run_at` means different things. While a run is in progress
 * it stays at the time that run was due (the executor settles the next one
 * when the run finishes). A program can also sit a little past due before
 * the scheduler picks it up, since its safety-net tick is a minute. Only
 * past that is it overdue, which is what someone asking "is it working?"
 * needs to see.
 */

import { describeGap, formatRelativeTime, minutesFromNow } from "../lib/local-time.js";

/**
 * How far past due a program can be, not yet started, and still read "due
 * now". Two scheduler safety-net ticks (60 seconds each).
 */
export const NEXT_RUN_DUE_GRACE_MINUTES = 2;

/**
 * The relative wording for a program's next run: "in 4 minutes", "running
 * now", "due now" or "overdue by 6 minutes". Null when nothing is scheduled.
 */
export function describeNextRun(
  nextRunAt: string | null,
  runningSince: string | null,
  now: Date,
): string | null {
  if (nextRunAt === null) return null;

  const minutes = minutesFromNow(nextRunAt, now);
  const isPast = minutes <= 0;
  if (!isPast) return formatRelativeTime(nextRunAt, now);

  const isRunning = runningSince !== null;
  if (isRunning) return "running now";

  const minutesOverdue = -minutes;
  const isWithinGrace = minutesOverdue < NEXT_RUN_DUE_GRACE_MINUTES;
  if (isWithinGrace) return "due now";
  return `overdue by ${describeGap(minutesOverdue)}`;
}
