/**
 * CLI database connection.
 *
 * Standalone Knex instance for the admin CLI. The connection details
 * come from the same `config` object the daemon uses — so TOML
 * `[database]` settings (and env-var fallbacks during the chunk-2
 * transition) drive both surfaces consistently.
 *
 * Direct DB access means current CLI commands are owner-only: we gate
 * on the SQLite file's UID matching the invoking user's UID, with a
 * helpful error otherwise. The chat CLI (which goes through the
 * SO_PEERCRED-authed socket) is unaffected — any user in the socket
 * group can use it. See tracker item for the planned refactor that
 * lets read-only CLI commands take the same socket path.
 */

import { userInfo } from "node:os";
import { statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import knex, { type Knex } from "knex";
import { config } from "../config/index.js";
import { getMigrationsConfig } from "../db/migrations-config.js";
import { CliError } from "./cli-error.js";

/**
 * Create a Knex instance for CLI use. Reads the daemon's `config`
 * object so DB connection settings stay in lockstep between surfaces.
 * Applies the same SQLite PRAGMAs as the app: foreign_keys, WAL,
 * busy_timeout.
 */
export function createCliDb(): Knex {
  const client = config.db.client;

  let connection: Knex.StaticConnectionConfig | string;
  if (client === "better-sqlite3") {
    const filename = (config.db.connection as { filename: string }).filename;
    assertDbFileOwnership(filename);
    connection = { filename };
  } else {
    connection = config.db.connection as string;
  }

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

  return knex({
    client,
    connection: connection as Knex.Config["connection"],
    useNullAsDefault: true,
    pool: { afterCreate },
    migrations: getMigrationsConfig(),
  });
}

/**
 * Refuse to open the SQLite file if the invoking user doesn't own it.
 *
 * This is the blunt-instrument gate that lets us ship the admin CLI
 * without accidentally letting a second user open-and-migrate (or just
 * confuse themselves opening) another user's agent state. Skipped when:
 *
 *   - The file doesn't exist yet (first-run / pre-migrations scenario —
 *     the normal code path will either succeed as a fresh create or fail
 *     with a clearer error).
 *   - The host doesn't expose UIDs (Windows — Sycamore targets Linux, but
 *     there's no reason to crash on other platforms).
 *   - The operator is root (uid 0), which can read everything anyway.
 *
 * See the docstring at the top of this file for the longer-term plan.
 */
function assertDbFileOwnership(filename: string): void {
  if (typeof process.getuid !== "function") return;
  const myUid = process.getuid();
  if (myUid === 0) return;

  let fileUid: number;
  try {
    fileUid = statSync(filename).uid;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    // Other errors (e.g. EACCES on the parent dir) will surface later
    // when better-sqlite3 tries to open the file; its message is clearer
    // than whatever we'd invent here.
    return;
  }

  if (fileUid === myUid) return;

  const me = userInfo().username;
  const owner = resolveUsername(fileUid);
  throw new CliError(
    [
      `Error: Sycamore's database is owned by ${owner}, but this command was run as '${me}'.`,
      "CLI admin commands currently require running as the Sycamore owner.",
      "",
      `Try:  sudo -u ${owner} ${process.argv.slice(1).join(" ")}`,
      "",
      "(The 'chat' command works for any user in the socket group.)",
    ].join("\n"),
  );
}

function resolveUsername(uid: number): string {
  // userInfo() only returns the *current* user, so shell out to `id` for
  // a foreign uid. Fall back to the numeric uid if anything goes wrong.
  try {
    const name = execFileSync("id", ["-un", String(uid)], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return name || `uid ${uid}`;
    // eslint-disable-next-line house/no-swallowed-catch -- any failure of `id` just means showing the numeric uid
  } catch {
    return `uid ${uid}`;
  }
}
