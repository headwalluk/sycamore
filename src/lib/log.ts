/**
 * Lightweight project logger.
 *
 * Wraps `process.stdout` / `process.stderr` with level filtering and a
 * human-readable line format. All Sycamore code must log through this
 * module — never `console.log`, never Fastify's built-in pino logger.
 *
 * See CLAUDE.md, "Logging".
 */

import { config } from "../config/index.js";
import { LOG_LEVELS, type LogLevel } from "../constants.js";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

// Cached once — constructing Intl.DateTimeFormat on every log line would
// be wasteful. `formatToParts(date)` always reflects the right offset for
// the given date (DST boundaries included), so a reused formatter is safe.
const LOG_TZ_FORMAT = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" });

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

function timezoneAbbreviation(date: Date): string {
  const parts = LOG_TZ_FORMAT.formatToParts(date);
  return parts.find((p) => p.type === "timeZoneName")?.value ?? "UTC";
}

function formatTimestamp(date: Date): string {
  // Local wall-clock time with tz abbreviation, so an operator reading
  // logs sees the same timezone the rest of the CLI uses (e.g.
  // `sycamore program list`'s Next run column). Format:
  //   "2026-04-17 10:15:54.321 BST"
  const ymd = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const hms = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  const ms = pad3(date.getMilliseconds());
  return `${ymd} ${hms}.${ms} ${timezoneAbbreviation(date)}`;
}

/**
 * One context value, JSON-encoded. An `Error` becomes its message (with its
 * `code`, when it has one): a plain `JSON.stringify` of an Error is `{}`,
 * because message and stack aren't enumerable, which hid the reason in every
 * `{ error: err }` log line.
 */
function formatValue(value: unknown): string {
  if (value instanceof Error) {
    const code = (value as Error & { code?: unknown }).code;
    const text = code !== undefined ? `${value.message} (${String(code)})` : value.message;
    return JSON.stringify(text);
  }
  return JSON.stringify(value);
}

function formatContext(context: unknown): string {
  if (context === undefined || context === null) {
    return "";
  }

  if (context instanceof Error) {
    const base = ` error="${context.message}"`;
    return context.stack ? `${base}\n${context.stack}` : base;
  }

  if (typeof context === "string") {
    return ` ${context}`;
  }

  if (typeof context === "object") {
    try {
      const entries = Object.entries(context as Record<string, unknown>);
      if (entries.length === 0) {
        return "";
      }
      return " " + entries.map(([key, value]) => `${key}=${formatValue(value)}`).join(" ");
      // eslint-disable-next-line house/no-swallowed-catch -- inside the logger; logging this would recurse
    } catch {
      return ` ${String(context)}`;
    }
  }

  return ` ${String(context)}`;
}

export class Logger {
  private readonly threshold: number;

  /** Set by `reserveStdout()`: every level then goes to stderr. */
  private isStdoutReserved = false;

  constructor(level: LogLevel) {
    this.threshold = LEVEL_ORDER[level];
  }

  /**
   * Keep stdout for a command's own output: from now on `debug` and `info`
   * go to stderr as well. A `--json` command calls this so a script parsing
   * its stdout sees only the JSON, not an info line printed before it.
   */
  reserveStdout(): void {
    this.isStdoutReserved = true;
  }

  private quietStream(): NodeJS.WriteStream {
    return this.isStdoutReserved ? process.stderr : process.stdout;
  }

  private emit(
    level: LogLevel,
    stream: NodeJS.WriteStream,
    message: string,
    context?: unknown,
  ): void {
    if (LEVEL_ORDER[level] < this.threshold) {
      return;
    }
    const timestamp = formatTimestamp(new Date());
    const paddedLevel = level.toUpperCase().padEnd(5);
    stream.write(`${timestamp} [${paddedLevel}] ${message}${formatContext(context)}\n`);
  }

  debug(message: string, context?: unknown): void {
    this.emit("debug", this.quietStream(), message, context);
  }

  info(message: string, context?: unknown): void {
    this.emit("info", this.quietStream(), message, context);
  }

  warn(message: string, context?: unknown): void {
    this.emit("warn", process.stderr, message, context);
  }

  error(message: string, context?: unknown): void {
    this.emit("error", process.stderr, message, context);
  }
}

// Ensure the configured level is a valid LogLevel at runtime. This should
// never fail (the config loader already validates it), but the check is
// cheap and protects against future refactors.
if (!LOG_LEVELS.includes(config.log.level)) {
  throw new Error(`Invalid log level in config: ${String(config.log.level)}`);
}

export const log = new Logger(config.log.level);
