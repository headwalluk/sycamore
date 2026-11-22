/**
 * Local-time helpers for prompt construction and tool results.
 *
 * Memory consolidation (and friends) need the LLM to render absolute
 * dates and times in the operator's local timezone — the agent runs on
 * one machine for one operator, so "tomorrow morning" should consolidate
 * into the operator's wall-clock time, not UTC.
 *
 * UTC ISO strings stay in the database (that's what we serialise turn
 * timestamps as); these helpers translate them to local strings only at
 * the prompt boundary.
 */

import { HARD_FALLBACK_LOCALE } from "../locale/index.js";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "Fri" from "Friday". */
const SHORT_DAY_NAME_LENGTH = 3;

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
const MINUTES_PER_MONTH = 30 * MINUTES_PER_DAY;

/** Below this many minutes, a gap is given in minutes. */
const GAP_IN_HOURS_FROM_MINUTES = 2 * MINUTES_PER_HOUR;
/** Below this many minutes, a gap is given in hours. */
const GAP_IN_DAYS_FROM_MINUTES = 2 * MINUTES_PER_DAY;
/** Below this many minutes, a gap is given in days. */
const GAP_IN_WEEKS_FROM_MINUTES = 14 * MINUTES_PER_DAY;
/** Below this many minutes, a gap is given in weeks; beyond it, months. */
const GAP_IN_MONTHS_FROM_MINUTES = 9 * MINUTES_PER_WEEK;

/** A time closer to now than this is "just now" or "in under a minute". */
const RELATIVE_NOW_MINUTES = 1;

/** Variables injected into prompt templates. */
export interface PromptTimeVars {
  /** Local date as YYYY-MM-DD. Stable for `{{current_date}}` callers. */
  current_date: string;
  /**
   * Local date + time + timezone abbreviation, e.g.
   * "Wednesday 2026-04-15 14:30 BST (UTC+01:00)".
   */
  current_datetime: string;
  /** Long timezone name as reported by the OS (e.g. "British Summer Time"). */
  timezone: string;
  /** Signed UTC offset like "+01:00" or "-05:00". */
  utc_offset: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function utcOffsetString(d: Date): string {
  const offsetMinutes = d.getTimezoneOffset();
  const sign = offsetMinutes <= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** `YYYY-MM-DD` in the host's local timezone. */
export function localDateString(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function localTimeString(d: Date, withSeconds = false): string {
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return withSeconds ? `${hms}:${pad2(d.getSeconds())}` : hms;
}

function timezoneAbbreviation(d: Date, locale: string): string {
  // "short" gives the abbreviation (BST, GMT, EDT, ...). Falls back to
  // an offset string on platforms that don't ship the data.
  const parts = new Intl.DateTimeFormat(locale, { timeZoneName: "short" }).formatToParts(d);
  return parts.find((p) => p.type === "timeZoneName")?.value ?? `UTC${utcOffsetString(d)}`;
}

function timezoneLongName(d: Date, locale: string): string {
  const parts = new Intl.DateTimeFormat(locale, { timeZoneName: "long" }).formatToParts(d);
  return parts.find((p) => p.type === "timeZoneName")?.value ?? "Unknown";
}

/**
 * Build the standard prompt-time variable set for "now" in local time.
 * Callers spread this into their template variables map.
 *
 * @param now — defaults to the current time.
 * @param locale — BCP-47 tag used for the timezone name's language.
 *   Defaults to `en-GB`. Pass the dispatch's resolved locale when
 *   producing user-facing (as opposed to prompt-internal) strings.
 */
export function buildPromptTimeVars(
  now: Date = new Date(),
  locale: string = HARD_FALLBACK_LOCALE,
): PromptTimeVars {
  const dayName = DAYS[now.getDay()];
  const offset = utcOffsetString(now);
  const abbr = timezoneAbbreviation(now, locale);
  return {
    current_date: localDateString(now),
    current_datetime: `${dayName} ${localDateString(now)} ${localTimeString(now)} ${abbr} (UTC${offset})`,
    timezone: timezoneLongName(now, locale),
    utc_offset: offset,
  };
}

function parseTimestamp(iso: string, caller: string): Date {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`${caller}: not a timestamp: ${iso}`);
  }
  return d;
}

/**
 * Short local "day date time zone", e.g. "Fri 2026-10-09 10:15 BST". Used
 * for a message's `<sent>` tag (M53) and the `_local` fields of tool results
 * (M58), so times look the same wherever the model sees them. Throws on an
 * unparseable timestamp: these are always times we wrote, so a bad one is a
 * bug.
 */
export function formatLocalTime(iso: string, locale: string = HARD_FALLBACK_LOCALE): string {
  const d = parseTimestamp(iso, "formatLocalTime");
  const shortDayName = DAYS[d.getDay()].slice(0, SHORT_DAY_NAME_LENGTH);
  return `${shortDayName} ${localDateString(d)} ${localTimeString(d)} ${timezoneAbbreviation(d, locale)}`;
}

/** The `<sent>` tag's time (M53). Same format as `formatLocalTime`. */
export function formatMessageTime(iso: string, locale: string = HARD_FALLBACK_LOCALE): string {
  return formatLocalTime(iso, locale);
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** A gap in rough units: "45 minutes", "3 hours", "2 days", "5 weeks", "4 months". */
export function describeGap(minutes: number): string {
  if (minutes < GAP_IN_HOURS_FROM_MINUTES) return plural(Math.round(minutes), "minute");
  if (minutes < GAP_IN_DAYS_FROM_MINUTES) {
    return plural(Math.round(minutes / MINUTES_PER_HOUR), "hour");
  }
  if (minutes < GAP_IN_WEEKS_FROM_MINUTES) {
    return plural(Math.round(minutes / MINUTES_PER_DAY), "day");
  }
  if (minutes < GAP_IN_MONTHS_FROM_MINUTES) {
    return plural(Math.round(minutes / MINUTES_PER_WEEK), "week");
  }
  return plural(Math.round(minutes / MINUTES_PER_MONTH), "month");
}

/**
 * Minutes from `now` to `iso`: positive in the future, negative in the past.
 * Throws on an unparseable timestamp.
 */
export function minutesFromNow(iso: string, now: Date): number {
  const d = parseTimestamp(iso, "minutesFromNow");
  return (d.getTime() - now.getTime()) / MS_PER_MINUTE;
}

/**
 * A time relative to `now`, in either direction: "just now", "5 minutes ago",
 * "in 4 minutes", "in under a minute", "3 hours ago". Uses `describeGap`'s
 * units, so it says "65 minutes ago" rather than rounding to an hour.
 */
export function formatRelativeTime(iso: string, now: Date): string {
  const minutes = minutesFromNow(iso, now);
  const isFuture = minutes > 0;
  const isNow = Math.abs(minutes) < RELATIVE_NOW_MINUTES;
  if (isNow) return isFuture ? "in under a minute" : "just now";

  const gap = describeGap(Math.abs(minutes));
  return isFuture ? `in ${gap}` : `${gap} ago`;
}

/**
 * Format a UTC ISO-8601 string as a local-time string suitable for
 * embedding in the user message of a consolidation/dream prompt.
 *
 * Returns the input unchanged if it can't be parsed — never throws,
 * because a malformed timestamp shouldn't sink an entire consolidation.
 */
export function formatIsoAsLocal(iso: string, locale: string = HARD_FALLBACK_LOCALE): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${localDateString(d)} ${localTimeString(d, true)} ${timezoneAbbreviation(d, locale)}`;
}
