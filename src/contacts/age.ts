/**
 * Age computation from a date-of-birth string.
 *
 * Stores DOB as ISO 8601 (`YYYY-MM-DD`) so the value is unambiguous
 * across locales and easy to validate. Computed age refreshes on
 * each request — the agent never sees a hard-coded "X is N years
 * old" that drifts as time passes.
 *
 * Used by `loadContactBio` to append a final sentence to the
 * operator-authored bio markdown when `contacts.metadata.dob` is set.
 */
import { log } from "../lib/log.js";

/**
 * Parse an ISO 8601 date-of-birth string into a Date. Returns null
 * for malformed input. Rejects anything that isn't strictly
 * `YYYY-MM-DD` to avoid the `new Date("1976")`-style ambiguity.
 */
export function parseDob(dob: string): Date | null {
  // Require exactly YYYY-MM-DD with leading zeros where appropriate.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;

  // Use UTC midnight so the same DOB string parses to the same
  // instant regardless of the host's timezone — age computations are
  // calendar-day comparisons, not wall-clock.
  const ms = Date.parse(`${dob}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;

  // `Date.parse` is lenient about month / day overflow (it'll silently
  // accept 2024-13-45 by rolling forward). Round-trip the parsed date
  // back to YYYY-MM-DD and compare to catch those.
  const parsed = new Date(ms);
  const roundTripped = parsed.toISOString().slice(0, 10);
  if (roundTripped !== dob) return null;

  return parsed;
}

/**
 * Compute someone's age in completed years on `today`. Returns null
 * for unparseable DOB or future-dated DOB.
 *
 * Calendar-correct: if today's month/day is before the DOB's
 * month/day in the current year, the birthday hasn't happened yet,
 * so age is one less than the year delta.
 *
 * Leap-day birthdays: a 29-Feb baby in a non-leap year is treated
 * as having their birthday on 1 March (one of two reasonable
 * conventions; matches what most humans assume).
 */
export function computeAge(dob: string, today: Date = new Date()): number | null {
  const birth = parseDob(dob);
  if (!birth) {
    log.debug("computeAge: unparseable dob", { dob });
    return null;
  }
  if (birth.getTime() > today.getTime()) {
    log.debug("computeAge: dob is in the future", { dob });
    return null;
  }

  // Compare in UTC to avoid timezone drift sliding age across a
  // birthday by a few hours. The DOB itself is calendar-canonical
  // (YYYY-MM-DD) so UTC vs local doesn't change the answer for any
  // realistic operator setup.
  const birthY = birth.getUTCFullYear();
  const birthM = birth.getUTCMonth();
  const birthD = birth.getUTCDate();
  const todayY = today.getUTCFullYear();
  const todayM = today.getUTCMonth();
  const todayD = today.getUTCDate();

  let age = todayY - birthY;
  // Birthday hasn't happened yet this year → decrement.
  if (todayM < birthM || (todayM === birthM && todayD < birthD)) {
    age -= 1;
  }
  return age < 0 ? null : age;
}
