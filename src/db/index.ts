import knex, { type Knex } from "knex";
import { config } from "../config/index.js";
import { getMigrationsConfig } from "./migrations-config.js";

/**
 * Configure SQLite connections.
 *
 * SQLite requires per-connection PRAGMAs — they don't persist across
 * connections (except journal_mode, which is sticky on the file but
 * we set it anyway for first-run and idempotency).
 *
 * - `foreign_keys = ON` — SQLite doesn't enforce FKs by default.
 * - `journal_mode = WAL` — allows concurrent readers + writer. Essential
 *   for the admin CLI to safely read/write while the agent is running.
 * - `busy_timeout = 5000` — when two writers overlap, retry for up to
 *   5 seconds instead of failing immediately with SQLITE_BUSY.
 */
function afterCreate(
  conn: { pragma: (stmt: string) => unknown },
  done: (err: unknown, conn: unknown) => void,
): void {
  if (config.db.client === "better-sqlite3") {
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

export const db: Knex = knex({
  client: config.db.client,
  connection: config.db.connection as Knex.Config["connection"],
  useNullAsDefault: true,
  pool: { afterCreate },
  migrations: getMigrationsConfig(),
});
