/**
 * Cron expression utilities for programs with a `cron` schedule.
 *
 * Thin wrapper around cron-parser for computing next fire times
 * from schedule expressions + IANA timezones, returned as ISO-8601
 * strings for `programs.next_run_at`.
 */

import { CronExpressionParser } from "cron-parser";

// ── Types ────────────────────────────────────────────────────────

export interface CronScheduleResult {
  /** ISO-8601 string of the next fire time. */
  nextFireAt: string;
  /** The Date object for the next fire time. */
  nextFireDate: Date;
}

// ── Core functions ───────────────────────────────────────────────

/**
 * Validate a cron schedule expression. Returns null if valid,
 * or an error message string if invalid.
 */
export function validateScheduleExpression(expression: string): string | null {
  try {
    CronExpressionParser.parse(expression);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Compute the next fire time from a schedule expression, timezone,
 * and reference time ("now" or the last fire time).
 *
 * @param expression — crontab-style schedule (e.g. "0 6 * * 1-6")
 * @param timezone  — IANA timezone (e.g. "Europe/London", "UTC")
 * @param from      — reference Date or ISO string to compute "next" from
 * @returns CronScheduleResult with the next fire time
 * @throws if the expression is invalid
 */
export function computeNextFireTime(
  expression: string,
  timezone: string,
  from: Date | string = new Date(),
): CronScheduleResult {
  const currentDate = typeof from === "string" ? new Date(from) : from;

  const parsed = CronExpressionParser.parse(expression, {
    currentDate,
    tz: timezone,
  });

  const nextCronDate = parsed.next();
  const nextFireDate = nextCronDate.toDate();
  const nextFireAt = nextFireDate.toISOString();

  return { nextFireAt, nextFireDate };
}

/**
 * Compute multiple upcoming fire times. Useful for previewing
 * a program's cron schedule with its upcoming runs.
 *
 * @param expression — crontab-style schedule
 * @param timezone  — IANA timezone
 * @param count     — how many future fire times to return
 * @param from      — reference Date or ISO string
 * @returns array of CronScheduleResults
 */
export function computeNextFireTimes(
  expression: string,
  timezone: string,
  count: number,
  from: Date | string = new Date(),
): CronScheduleResult[] {
  const currentDate = typeof from === "string" ? new Date(from) : from;

  const parsed = CronExpressionParser.parse(expression, {
    currentDate,
    tz: timezone,
  });

  const results: CronScheduleResult[] = [];
  for (let i = 0; i < count; i++) {
    const nextCronDate = parsed.next();
    const nextFireDate = nextCronDate.toDate();
    results.push({
      nextFireAt: nextFireDate.toISOString(),
      nextFireDate,
    });
  }

  return results;
}
