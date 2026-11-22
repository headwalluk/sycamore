/**
 * Knex CLI configuration.
 *
 * This file is used by `npx knex migrate:*` commands. It loads
 * `~/.sycamore/sycamore.toml` directly to derive the database
 * connection — the same source of truth the daemon uses, so
 * `migrate:make` / `migrate:latest` / `migrate:rollback` always run
 * against the operator's actual DB. No `process.env` reads except
 * the OS-standard `HOME` path.
 */

import type { Knex } from "knex";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { resolveDirectories } from "./src/directories.js";
import { assertTomlPermissions, loadTomlConfig } from "./src/config/toml.js";
import { DEFAULTS } from "./src/constants.js";
import { getMigrationsConfig } from "./src/db/migrations-config.js";

const dirs = resolveDirectories();
const tomlPath = `${dirs.sycamore}/sycamore.toml`;
assertTomlPermissions(tomlPath);
const toml = loadTomlConfig(tomlPath);

const client = toml.database.client ?? DEFAULTS.DB_CLIENT;
const defaultDbFile = resolve(homedir(), ".sycamore/data/sycamore.sqlite");

function buildConnection(): Knex.StaticConnectionConfig | string {
  if (client === "better-sqlite3") {
    return { filename: toml.database.file ?? defaultDbFile };
  }
  // pg or mysql2: require a connection string.
  const conn = toml.database.connection;
  if (!conn) {
    throw new Error(
      `[database] client = "${client}" requires connection = "..." (e.g. a postgres:// or mysql:// URL) in sycamore.toml.`,
    );
  }
  return conn;
}

/**
 * Configure SQLite connections: FK enforcement, WAL mode, busy timeout.
 * See src/db/index.ts for the rationale on each PRAGMA.
 */
function afterCreate(
  conn: { pragma: (stmt: string) => unknown },
  done: (err: unknown, conn: unknown) => void,
): void {
  if (client === "better-sqlite3") {
    try {
      conn.pragma("foreign_keys = ON");
      conn.pragma("journal_mode = WAL");
      conn.pragma("busy_timeout = 5000");
      done(null, conn);
    } catch (err) {
      done(err, conn);
    }
  } else {
    done(null, conn);
  }
}

const shared: Knex.Config = {
  client,
  connection: buildConnection(),
  useNullAsDefault: true,
  pool: { afterCreate },
  migrations: getMigrationsConfig(),
};

const knexConfig: Record<string, Knex.Config> = {
  development: shared,
  production: shared,
  test: shared,
};

export default knexConfig;
