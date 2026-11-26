/**
 * Pure parser functions used by the config module.
 *
 * These are kept separate from `src/config/index.ts` so they can be tested
 * in isolation. Importing `src/config/index.ts` loads the operator's
 * `~/.sycamore/sycamore.toml` as a top-level side effect; importing this
 * file does not.
 *
 * Each is a pure function: it takes raw input (or `undefined`) and returns
 * a validated, typed value, or throws a clear error naming the setting.
 */

import { DEFAULTS, NODE_ENVIRONMENTS, type DbClient, type NodeEnvironment } from "../constants.js";

/** The shape of a resolved database connection value. */
export type DbConnection = { filename: string } | string;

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
 * Build the database connection value from a validated client and the
 * `[database] file` and `connection` settings.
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
      `[database] client = "${client}" needs [database] connection (a connection string) in sycamore.toml.`,
    );
  }
  return dbConnection;
}
