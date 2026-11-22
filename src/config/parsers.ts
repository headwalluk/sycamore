/**
 * Pure parser functions used by the config module.
 *
 * These are kept separate from `src/config/index.ts` so they can be tested
 * in isolation. Importing `src/config/index.ts` loads the operator's
 * `~/.sycamore/sycamore.toml` as a top-level side effect; importing this
 * file does not.
 *
 * Every parser here is a pure function: it takes a raw string (or
 * `undefined`) and returns a validated, typed value, or throws a clear
 * error listing the acceptable options. This is the "fail loudly" rule
 * from CLAUDE.md applied to configuration.
 */

import {
  DB_CLIENTS,
  DEFAULTS,
  LOG_LEVELS,
  NODE_ENVIRONMENTS,
  type DbClient,
  type LogLevel,
  type NodeEnvironment,
} from "../constants.js";

/** The shape of a resolved database connection value. */
export type DbConnection = { filename: string } | string;

const PORT_MIN = 1;
const PORT_MAX = 65535;
const POSITIVE_INTEGER_REGEX = /^\d+$/;

/**
 * Validate a raw `NODE_ENV` string.
 * Returns the default (`production`) when `raw` is `undefined`, so a
 * forgotten `NODE_ENV` fails closed.
 */
export function parseNodeEnv(raw: string | undefined): NodeEnvironment {
  if (raw === undefined) {
    return DEFAULTS.NODE_ENV;
  }
  if (NODE_ENVIRONMENTS.includes(raw as NodeEnvironment)) {
    return raw as NodeEnvironment;
  }
  throw new Error(`Invalid NODE_ENV: "${raw}". Must be one of: ${NODE_ENVIRONMENTS.join(", ")}.`);
}

/**
 * Validate a raw `DB_CLIENT` string.
 * Returns the default (`better-sqlite3`) when `raw` is `undefined`.
 */
export function parseDbClient(raw: string | undefined): DbClient {
  if (raw === undefined) {
    return DEFAULTS.DB_CLIENT;
  }
  if (DB_CLIENTS.includes(raw as DbClient)) {
    return raw as DbClient;
  }
  throw new Error(`Invalid DB_CLIENT: "${raw}". Must be one of: ${DB_CLIENTS.join(", ")}.`);
}

/**
 * Validate a raw `LOG_LEVEL` string.
 * Returns the default (`info`) when `raw` is `undefined`.
 */
export function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined) {
    return DEFAULTS.LOG_LEVEL;
  }
  if (LOG_LEVELS.includes(raw as LogLevel)) {
    return raw as LogLevel;
  }
  throw new Error(`Invalid LOG_LEVEL: "${raw}". Must be one of: ${LOG_LEVELS.join(", ")}.`);
}

/**
 * Validate a raw port string. Rejects anything that isn't a bare sequence
 * of digits falling within the TCP port range. Note that `Number.parseInt`
 * alone is too lenient — it silently accepts `"3000abc"` as `3000` — so we
 * use a regex as the first gate.
 */
export function parsePort(raw: string, key: string): number {
  if (!POSITIVE_INTEGER_REGEX.test(raw)) {
    throw new Error(
      `Invalid ${key}: "${raw}". Must be an integer between ${PORT_MIN} and ${PORT_MAX}.`,
    );
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < PORT_MIN || parsed > PORT_MAX) {
    throw new Error(
      `Invalid ${key}: "${raw}". Must be an integer between ${PORT_MIN} and ${PORT_MAX}.`,
    );
  }
  return parsed;
}

/**
 * Parse a boolean env var (`"true"` / `"false"`).
 *
 * Returns `fallback` when `raw` is `undefined`. Throws on any value other
 * than the two exact strings — no "truthy" guessing.
 */
export function parseBool(raw: string | undefined, key: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Invalid ${key}: "${raw}". Must be "true" or "false".`);
}

/**
 * Parse the `TOOLS_ENABLED` env var — a comma-separated list of tool names.
 *
 * Returns an empty array when `raw` is `undefined` or empty (tools are
 * disabled by default). Whitespace around names is trimmed; empty segments
 * (from trailing commas or double commas) are silently dropped.
 */
export function parseToolsEnabled(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Build the database connection value from a validated client and the
 * (raw) `DB_FILE` and `DB_CONNECTION` env vars.
 *
 * For SQLite, returns an object with the filename. When `dbFile` is
 * unset, falls back to `defaultDbFile` (expected to be an already-
 * resolved absolute path from the caller). For Postgres / MySQL,
 * returns the connection string, throwing if it is missing or empty.
 */
export function buildDbConnection(
  client: DbClient,
  dbFile: string | undefined,
  dbConnection: string | undefined,
  defaultDbFile: string = DEFAULTS.DB_FILE_PATH,
): DbConnection {
  if (client === "better-sqlite3") {
    const filename = dbFile && dbFile.length > 0 ? dbFile : defaultDbFile;
    return { filename };
  }

  if (!dbConnection || dbConnection.length === 0) {
    throw new Error(
      `DB_CLIENT="${client}" requires DB_CONNECTION to be set in .env (connection string).`,
    );
  }
  return dbConnection;
}
