/**
 * Times in tool results (M58).
 *
 * Tools store and return times as UTC ISO strings, and models are poor at
 * the time-zone arithmetic: Robin read a program's UTC `last_run_at`
 * against the host's BST clock and reported it an hour stale. So beside
 * every UTC `*_at` field a tool returns, it also gives:
 *
 *   - `*_local`: the host's local time, e.g. "Thu 2026-10-15 09:58 BST"
 *     (the same format as M53's `<sent>` tags);
 *   - `*_relative`: "1 minute ago", "in 4 minutes", worked out at the call;
 *
 * plus one `as_of` per result: the local time the relative times were
 * worked out, since a tool result stays in the conversation long after
 * "1 minute ago" stopped being true.
 *
 * The UTC field always stays. It's the source of truth.
 */

import { formatLocalTime, formatRelativeTime } from "../lib/local-time.js";

/** One sentence for tool descriptions that return these fields. */
export const TOOL_TIMES_DESCRIPTION =
  "Times come as UTC (`*_at`), the host's local time (`*_local`) and relative to `as_of`, " +
  "the local time of this call (`*_relative`). Read the local and relative ones.";

/** Local time for a nullable UTC timestamp. */
export function localOrNull(iso: string | null): string | null {
  if (iso === null) return null;
  return formatLocalTime(iso);
}

/** Relative time for a nullable UTC timestamp. */
export function relativeOrNull(iso: string | null, now: Date): string | null {
  if (iso === null) return null;
  return formatRelativeTime(iso, now);
}

/** The `as_of` value: `now` in local time. */
export function asOf(now: Date): string {
  return formatLocalTime(now.toISOString());
}

/**
 * `fetched_at` and `fetched_local` for a result fetched just now. No
 * relative time: it would always be "just now".
 */
export function fetchedNow(): { fetched_at: string; fetched_local: string } {
  const fetchedAt = new Date().toISOString();
  return { fetched_at: fetchedAt, fetched_local: formatLocalTime(fetchedAt) };
}
