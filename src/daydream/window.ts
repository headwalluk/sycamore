/**
 * Daydream windows, periods and the agent-local clock (M50.1, M50.2).
 *
 * Daydreams only fire inside an operator-configured window of agent-local
 * time, `"09:00-21:00"` by default. There's little point daydreaming at 03:00,
 * just after the dream. A window may cross midnight (`"21:00-05:00"`) for a
 * night-shift agent.
 *
 * Since M50.2 the day can hold several **periods**, each a window with its
 * own idle time and gap (quiet early mornings can daydream more often than a
 * busy afternoon). Periods may not overlap; outside every period there are
 * no daydreams. The flat single-window config is simply one period.
 *
 * "Agent-local" is the host's timezone, the same clock the log lines and the
 * CLI use. Pure functions, no I/O.
 */

/** A parsed window, as minutes past local midnight. `end` is exclusive. */
export interface DaydreamWindow {
  startMinute: number;
  endMinute: number;
}

/**
 * A daydream period (M50.2): a window of the day with its own idle time and
 * minimum gap. The daily cap stays one number for the whole day.
 */
export interface DaydreamPeriod {
  window: DaydreamWindow;
  /** The window as configured, `"HH:MM-HH:MM"`, for logs and errors. */
  windowText: string;
  /** Minutes with no human conversation before a daydream can fire. */
  idleMinutes: number;
  /** Minimum minutes since the last daydream attempt, in any period. */
  minGapMinutes: number;
}

/** An agent-local reading of an instant. */
export interface LocalClockReading {
  /** Agent-local calendar date, `YYYY-MM-DD`. The unit `max_per_day` counts in. */
  dateKey: string;
  /** Minutes past agent-local midnight, 0 to 1439. */
  minuteOfDay: number;
}

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const LAST_HOUR = 23;
const LAST_MINUTE = 59;
/** `HH:MM-HH:MM`, 24-hour, zero-padded. `24:00` is allowed as an end. */
const WINDOW_PATTERN = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/;
const END_OF_DAY = "24:00";
const FALLBACK_TIMEZONE = "UTC";

function parseStart(hours: number, minutes: number, raw: string): number {
  const isValid = hours <= LAST_HOUR && minutes <= LAST_MINUTE;
  if (!isValid) {
    throw new Error(`daydream window "${raw}": start time is not a valid 24-hour time`);
  }
  return hours * MINUTES_PER_HOUR + minutes;
}

function parseEnd(hours: number, minutes: number, raw: string, endText: string): number {
  if (endText === END_OF_DAY) return MINUTES_PER_DAY;
  const isValid = hours <= LAST_HOUR && minutes <= LAST_MINUTE;
  if (!isValid) {
    throw new Error(`daydream window "${raw}": end time is not a valid 24-hour time`);
  }
  return hours * MINUTES_PER_HOUR + minutes;
}

/**
 * Parse `"HH:MM-HH:MM"` into a window. Throws a descriptive error on anything
 * else, including an empty window (start equals end): config fails loudly.
 */
export function parseDaydreamWindow(raw: string): DaydreamWindow {
  const match = WINDOW_PATTERN.exec(raw.trim());
  if (!match) {
    throw new Error(
      `daydream window "${raw}" must look like "09:00-21:00" (24-hour HH:MM-HH:MM, agent-local time)`,
    );
  }
  const [, startHours, startMinutes, endHours, endMinutes] = match;
  const endText = `${endHours}:${endMinutes}`;
  const startMinute = parseStart(Number(startHours), Number(startMinutes), raw);
  const endMinute = parseEnd(Number(endHours), Number(endMinutes), raw, endText);

  // A window that crosses midnight has start > end, which is fine. Only an
  // empty window is refused. ("00:00-24:00" is the whole day.)
  const isEmpty = startMinute === endMinute;
  if (isEmpty) {
    throw new Error(`daydream window "${raw}" is empty: start and end are the same time`);
  }
  return { startMinute, endMinute };
}

/** Whether a local minute-of-day falls inside the window (end exclusive). */
export function isInsideWindow(window: DaydreamWindow, minuteOfDay: number): boolean {
  const crossesMidnight = window.startMinute > window.endMinute;
  if (crossesMidnight) {
    return minuteOfDay >= window.startMinute || minuteOfDay < window.endMinute;
  }
  return minuteOfDay >= window.startMinute && minuteOfDay < window.endMinute;
}

/**
 * The period a local minute-of-day falls in, or null when it's outside every
 * period (no daydreams then). Periods don't overlap, so there's at most one.
 */
export function findDaydreamPeriod(
  periods: readonly DaydreamPeriod[],
  minuteOfDay: number,
): DaydreamPeriod | null {
  const found = periods.find((period) => isInsideWindow(period.window, minuteOfDay));
  return found ?? null;
}

/**
 * Throw if any two periods share a minute. Each period marks its minutes on
 * a 1,440-minute day, which copes with windows that cross midnight without
 * any interval arithmetic.
 */
export function assertPeriodsDoNotOverlap(periods: readonly DaydreamPeriod[]): void {
  const owners: (string | null)[] = new Array<string | null>(MINUTES_PER_DAY).fill(null);
  for (const period of periods) {
    for (let minute = 0; minute < MINUTES_PER_DAY; minute++) {
      if (!isInsideWindow(period.window, minute)) continue;
      const owner = owners[minute];
      if (owner !== null) {
        throw new Error(
          `daydream periods "${owner}" and "${period.windowText}" overlap at ${formatMinute(minute)}`,
        );
      }
      owners[minute] = period.windowText;
    }
  }
}

function formatMinute(minuteOfDay: number): string {
  const hours = Math.floor(minuteOfDay / MINUTES_PER_HOUR);
  const minutes = minuteOfDay % MINUTES_PER_HOUR;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

/** Read an instant on the agent-local clock of `timezone` (an IANA name). */
export function readLocalClock(instantIso: string, timezone: string): LocalClockReading {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(instantIso));
  const part = (type: Intl.DateTimeFormatPartTypes): string => {
    const found = parts.find((p) => p.type === type);
    if (!found) throw new Error(`readLocalClock: no ${type} part for ${instantIso} in ${timezone}`);
    return found.value;
  };

  const dateKey = `${part("year")}-${part("month")}-${part("day")}`;
  const minuteOfDay = Number(part("hour")) * MINUTES_PER_HOUR + Number(part("minute"));
  return { dateKey, minuteOfDay };
}

/** The host's IANA timezone, the agent-local clock. Falls back to UTC. */
export function hostTimezone(): string {
  const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const hasTimezone = typeof resolved === "string" && resolved.trim().length > 0;
  return hasTimezone ? resolved : FALLBACK_TIMEZONE;
}
