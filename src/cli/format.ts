/**
 * CLI output formatting utilities.
 *
 * Clean, human-readable output for the admin CLI. No ANSI colours
 * (keep it simple, pipe-friendly, and accessible). Aligns columns
 * by padding to the widest value in each column.
 */

import {
  formatLocalTime,
  formatRelativeTime,
  localDateString,
  minutesFromNow,
} from "../lib/local-time.js";

/**
 * Render a table with aligned columns.
 * Headers are uppercased. Rows are string arrays matching header count.
 */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));

  const headerLine = headers.map((h, i) => h.toUpperCase().padEnd(widths[i])).join("  ");
  const dataLines = rows.map((row) =>
    row.map((cell, i) => (cell ?? "").padEnd(widths[i])).join("  "),
  );

  return [headerLine, ...dataLines].join("\n");
}

/**
 * Render key-value pairs in a readable format.
 * Keys are right-padded to align values.
 */
export function kv(pairs: Array<[string, string]>): string {
  const maxKey = Math.max(...pairs.map(([k]) => k.length));
  return pairs.map(([key, value]) => `  ${key.padEnd(maxKey)}  ${value}`).join("\n");
}

/**
 * Truncate text to a maximum length, appending "..." if truncated.
 */
export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + "...";
}

/** Beyond this many days either way, a table cell shows the date instead. */
const RELATIVE_TIME_MAX_DAYS = 30;
const MINUTES_PER_DAY = 24 * 60;

/**
 * Format an ISO-8601 timestamp as a relative time string, in either
 * direction: "just now", "5 minutes ago", "in 4 minutes", "3 hours ago".
 * Beyond 30 days either way, the date. Same wording as the agent's tool
 * results (M58).
 */
export function relativeTime(iso: string): string {
  const now = new Date();
  const days = Math.abs(minutesFromNow(iso, now)) / MINUTES_PER_DAY;
  if (days > RELATIVE_TIME_MAX_DAYS) return localDateString(new Date(iso));
  return formatRelativeTime(iso, now);
}

/**
 * A timestamp for a detail view: local time with the relative time in
 * brackets, e.g. "Thu 2026-10-15 09:58 BST (1 minute ago)".
 */
export function localWithRelative(iso: string): string {
  return `${formatLocalTime(iso)} (${formatRelativeTime(iso, new Date())})`;
}

/**
 * Format a UUID for compact display — first 8 characters.
 */
export function shortId(uuid: string): string {
  return uuid.slice(0, 8);
}
