/**
 * Database commands — migrate, backup, restore.
 *
 * `migrate` applies any pending knex migrations. The daemon does not
 * auto-migrate in production (schema changes are an explicit operator
 * decision); this command is how the operator runs them.
 *
 * `backup` dumps the database to stdout as SQL, composable with unix
 * pipes:
 *   ./bin/sycamore database backup | gzip -9 > backup.sql.gz
 *
 * `restore` reads SQL from stdin:
 *   gunzip -c backup.sql.gz | ./bin/sycamore database restore --force
 *
 * Engine-specific: uses sqlite3 CLI for SQLite, pg_dump/pg_restore for
 * Postgres, mysqldump/mysql for MySQL. The output format is always SQL.
 */

import { spawnSync } from "node:child_process";
import { Command } from "commander";
import type { Knex } from "knex";
import { config } from "../../config/index.js";
import { alignMigrationNames } from "../../db/migrations-config.js";

function getDbClient(): string {
  return config.db.client;
}

function getSqlitePath(): string {
  return (config.db.connection as { filename: string }).filename;
}

function getDbConnectionString(): string | undefined {
  const conn = config.db.connection;
  return typeof conn === "string" ? conn : undefined;
}

const MYSQL_DEFAULT_PORT = "3306";

/** How to run a database client: its arguments and its environment. */
export interface ClientInvocation {
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** What a restore run reports: success, or psql's or mysql's own reason. */
export type RestoreResult = { ok: true } | { ok: false; reason: string };

/**
 * psql / pg_dump arguments for a connection URL. The password moves out of
 * the URL into `PGPASSWORD`, because arguments are visible to every user on
 * the host through `ps`, and the environment isn't. URL parts are
 * percent-encoded, so the password is decoded on the way.
 */
export function postgresInvocation(connStr: string, leadingArgs: string[] = []): ClientInvocation {
  const url = new URL(connStr);
  const password = decodeURIComponent(url.password);
  url.password = "";
  // eslint-disable-next-line no-restricted-properties -- the client process inherits the operator's environment
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (password !== "") env.PGPASSWORD = password;
  return { args: [...leadingArgs, url.toString()], env };
}

/**
 * mysql / mysqldump arguments for a connection URL. The password goes in
 * `MYSQL_PWD`, not `-p<password>`, which would show in `ps`.
 */
export function mysqlInvocation(connStr: string): ClientInvocation {
  const url = new URL(connStr);
  const password = decodeURIComponent(url.password);
  // eslint-disable-next-line no-restricted-properties -- the client process inherits the operator's environment
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (password !== "") env.MYSQL_PWD = password;
  const args = [
    `-h${url.hostname}`,
    `-P${url.port || MYSQL_DEFAULT_PORT}`,
    `-u${decodeURIComponent(url.username)}`,
    decodeURIComponent(url.pathname.slice(1)), // database name
  ];
  return { args, env };
}

/**
 * Run a client that reads SQL on stdin: from `input` when given (tests),
 * otherwise from this process's stdin. No shell is involved.
 */
function runRestoreClient(
  binary: string,
  invocation: ClientInvocation,
  input?: Buffer,
): RestoreResult {
  const result = spawnSync(binary, invocation.args, {
    env: invocation.env,
    ...(input === undefined
      ? { stdio: ["inherit", "pipe", "pipe"] as const }
      : { input, stdio: ["pipe", "pipe", "pipe"] as const }),
  });
  if (result.status === 0) {
    return { ok: true };
  }
  const reason = result.error?.message ?? result.stderr?.toString().trim();
  return { ok: false, reason: reason || "unknown error" };
}

/** Restore a Postgres database from SQL with psql. */
export function restorePostgres(connStr: string, input?: Buffer): RestoreResult {
  return runRestoreClient("psql", postgresInvocation(connStr), input);
}

/** Restore a MySQL database from SQL with mysql. */
export function restoreMysql(connStr: string, input?: Buffer): RestoreResult {
  return runRestoreClient("mysql", mysqlInvocation(connStr), input);
}

export function registerDatabaseCommands(program: Command, db: Knex): void {
  const cmd = program
    .command("database")
    .alias("db")
    .description("Database migrate, backup, and restore");

  cmd
    .command("migrate")
    .description("Apply pending database migrations.")
    .option("--status", "show pending migrations without applying anything")
    .action(async (opts: { status?: boolean }) => {
      try {
        await alignMigrationNames(db);
        if (opts.status) {
          const [completed, pending] = (await db.migrate.list()) as [unknown[], unknown[]];
          console.log(`Applied:  ${completed.length}`);
          console.log(`Pending:  ${pending.length}`);
          if (pending.length > 0) {
            console.log("");
            console.log("Pending migrations (in order):");
            for (const entry of pending) {
              const name =
                typeof entry === "string"
                  ? entry
                  : ((entry as { file: string }).file ?? String(entry));
              console.log(`  ${name}`);
            }
          }
          return;
        }

        const [batch, applied] = (await db.migrate.latest()) as [number, string[]];
        if (applied.length === 0) {
          console.log("Database is up to date — no pending migrations.");
          return;
        }
        console.log(`Applied ${applied.length} migration(s) in batch ${batch}:`);
        for (const name of applied) console.log(`  ${name}`);
      } catch (err) {
        console.error(`migration failed: ${(err as Error).message}`);
        process.exitCode = 1;
      }
    });

  cmd
    .command("backup")
    .description("Dump the database to stdout as SQL")
    .action(async () => {
      const client = getDbClient();

      // Close the CLI's connection before backup to avoid locking issues.
      await db.destroy();

      if (client === "better-sqlite3") {
        const dbPath = getSqlitePath();
        const result = spawnSync("sqlite3", [dbPath, ".dump"], {
          stdio: ["ignore", "inherit", "pipe"],
        });

        if (result.status !== 0) {
          const stderr = result.stderr?.toString().trim();
          if (result.error?.message?.includes("ENOENT")) {
            console.error(
              "Error: sqlite3 CLI tool not found. Install it:\n" +
                "  Debian/Ubuntu: sudo apt install sqlite3\n" +
                "  macOS: brew install sqlite3",
            );
          } else {
            console.error(`sqlite3 dump failed: ${stderr || "unknown error"}`);
          }
          process.exitCode = 1;
        }
      } else if (client === "pg") {
        const connStr = getDbConnectionString();
        if (!connStr) {
          console.error("DB_CONNECTION is required for pg backup.");
          process.exitCode = 1;
          return;
        }

        const invocation = postgresInvocation(connStr, ["--no-owner", "--no-acl"]);
        const result = spawnSync("pg_dump", invocation.args, {
          env: invocation.env,
          stdio: ["ignore", "inherit", "pipe"],
        });

        if (result.status !== 0) {
          console.error(`pg_dump failed: ${result.stderr?.toString().trim() || "unknown error"}`);
          process.exitCode = 1;
        }
      } else if (client === "mysql2") {
        const connStr = getDbConnectionString();
        if (!connStr) {
          console.error("DB_CONNECTION is required for mysql2 backup.");
          process.exitCode = 1;
          return;
        }

        const invocation = mysqlInvocation(connStr);
        const result = spawnSync("mysqldump", invocation.args, {
          env: invocation.env,
          stdio: ["ignore", "inherit", "pipe"],
        });

        if (result.status !== 0) {
          console.error(`mysqldump failed: ${result.stderr?.toString().trim() || "unknown error"}`);
          process.exitCode = 1;
        }
      } else {
        console.error(`Unsupported DB client for backup: ${client}`);
        process.exitCode = 1;
      }
    });

  cmd
    .command("restore")
    .description("Restore the database from SQL on stdin")
    .option("--force", "Skip confirmation (required)")
    .action(async (opts: { force?: boolean }) => {
      if (!opts.force) {
        console.error(
          "Restore will overwrite the current database. Use --force to confirm.\n" +
            "Example: gunzip -c backup.sql.gz | ./bin/sycamore database restore --force",
        );
        process.exitCode = 1;
        return;
      }

      const client = getDbClient();

      // Close the CLI's connection before restore.
      await db.destroy();

      if (client === "better-sqlite3") {
        const dbPath = getSqlitePath();

        // sqlite3 reads SQL from stdin when piped.
        const result = spawnSync("sqlite3", [dbPath], {
          stdio: ["inherit", "pipe", "pipe"],
        });

        if (result.status !== 0) {
          console.error(
            `sqlite3 restore failed: ${result.stderr?.toString().trim() || "unknown error"}`,
          );
          process.exitCode = 1;
        } else {
          console.error("Database restored successfully.");
        }
      } else if (client === "pg") {
        const connStr = getDbConnectionString();
        if (!connStr) {
          console.error("DB_CONNECTION is required for pg restore.");
          process.exitCode = 1;
          return;
        }

        // No shell in between, so punctuation in the URL reaches psql
        // unchanged; the password travels in the environment.
        const result = restorePostgres(connStr);
        if (!result.ok) {
          console.error(`psql restore failed: ${result.reason}`);
          process.exitCode = 1;
        } else {
          console.error("Database restored successfully.");
        }
      } else if (client === "mysql2") {
        const connStr = getDbConnectionString();
        if (!connStr) {
          console.error("DB_CONNECTION is required for mysql2 restore.");
          process.exitCode = 1;
          return;
        }

        const result = restoreMysql(connStr);
        if (!result.ok) {
          console.error(`mysql restore failed: ${result.reason}`);
          process.exitCode = 1;
        } else {
          console.error("Database restored successfully.");
        }
      } else {
        console.error(`Unsupported DB client for restore: ${client}`);
        process.exitCode = 1;
      }
    });
}
