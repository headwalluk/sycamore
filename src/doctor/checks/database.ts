/**
 * Database checks: the SQLite file exists, belongs to the agent user, isn't
 * readable by everyone, and has no migrations waiting.
 *
 * Strictly read-only. Knex's own `migrate.list` creates its bookkeeping
 * tables when they're missing, which is a write, so doctor opens SQLite
 * read-only and compares the migration files with `knex_migrations` itself.
 * (Sycamore's `src/db/migrations-config.ts` does the same lookup but imports
 * the logger, which doctor mustn't.)
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { FILE_PERMISSIONS } from "../../constants.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

const SQLITE_CLIENT = "better-sqlite3";
const DEFAULT_DB_FILE = "sycamore.sqlite";
const MIGRATIONS_TABLE = "knex_migrations";
/** A migration file: a 14-digit timestamp, a name, and .ts or .js. */
const MIGRATION_FILE = /^\d{14}_[\w-]+\.(ts|js)$/;
const WORLD_READABLE_BIT = 0o004;
const OTHERS_EXECUTE_BIT = 0o001;

/** A migration's name without its extension, so dev (.ts) and built (.js) records compare equal. */
function migrationName(file: string): string {
  return basename(file).replace(/\.(ts|js)$/, "");
}

/** Every migration this build ships, by name. */
export function shippedMigrations(
  directory: string = fileURLToPath(new URL("../../db/migrations/", import.meta.url)),
): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((file) => MIGRATION_FILE.test(file))
    .map(migrationName)
    .sort();
}

/** Migrations shipped but not yet recorded as applied. */
export function pendingMigrations(dbPath: string, shipped: readonly string[]): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(MIGRATIONS_TABLE);
    if (!hasTable) return [...shipped];
    const rows = db.prepare(`SELECT name FROM ${MIGRATIONS_TABLE}`).all() as { name: string }[];
    const applied = new Set(rows.map((row) => migrationName(row.name)));
    return shipped.filter((name) => !applied.has(name));
  } finally {
    db.close();
  }
}

/** Reads a path's mode; injectable so tests don't depend on real directory modes. */
export type ModeOf = (path: string) => number;
const realModeOf: ModeOf = (path) => statSync(path).mode;

/**
 * Whether other users can read the database. They can only if the file is
 * world-readable *and* every directory from / down to it lets them through
 * (the execute bit). A 0700 home or ~/.sycamore protects everything inside,
 * however loose the modes below it.
 */
export function exposureResults(
  dbPath: string,
  dataDir: string,
  modeOf: ModeOf = realModeOf,
): CheckResult[] {
  const isFileReadable = (modeOf(dbPath) & WORLD_READABLE_BIT) !== 0;
  if (!isFileReadable) return [];
  const ancestors: string[] = [];
  for (let current = dirname(dbPath); ; current = dirname(current)) {
    ancestors.push(current);
    if (dirname(current) === current) break;
  }
  const isReachable = ancestors.every((dir) => (modeOf(dir) & OTHERS_EXECUTE_BIT) !== 0);
  if (!isReachable) return [];
  return [
    {
      status: CHECK_STATUS.error,
      message: `${dbPath} is world-readable and every directory above it is open: anyone on this host can read every conversation`,
      fix: `chmod ${octal(FILE_PERMISSIONS.DATA_DIR_MODE)} ${dataDir} && chmod 600 ${dbPath}`,
    },
  ];
}

function octal(mode: number): string {
  return `0${mode.toString(8).padStart(3, "0")}`;
}

/**
 * The SQLite file the config points at, or `undefined` when the config uses
 * another database client. Assumes the config loaded.
 */
export function sqlitePathFor(
  parsed: NonNullable<DoctorContext["toml"]["parsed"]>,
  ctx: Pick<DoctorContext, "home" | "dirs">,
): string | undefined {
  const client = parsed.database.client ?? SQLITE_CLIENT;
  if (client !== SQLITE_CLIENT) return undefined;
  const configuredFile = parsed.database.file?.trim();
  return configuredFile
    ? configuredFile.replace(/^~(?=\/)/, ctx.home)
    : `${ctx.dirs.data}/${DEFAULT_DB_FILE}`;
}

export function databaseResults(ctx: DoctorContext): CheckResult[] {
  const parsed = ctx.toml.parsed;
  if (!parsed) {
    return [{ status: CHECK_STATUS.skipped, message: "skipped: the config didn't load" }];
  }
  const dbPath = sqlitePathFor(parsed, ctx);
  if (dbPath === undefined) {
    return [
      {
        status: CHECK_STATUS.info,
        message: `${parsed.database.client ?? SQLITE_CLIENT} database: doctor only checks SQLite for now`,
      },
    ];
  }

  if (!existsSync(dbPath)) {
    return [
      {
        status: CHECK_STATUS.error,
        message: `${dbPath} doesn't exist`,
        fix: "sycamore database migrate (or start the daemon once)",
      },
    ];
  }

  const results: CheckResult[] = [];
  const stat = statSync(dbPath);
  const ownerUid = process.getuid?.();
  if (ownerUid !== undefined && stat.uid !== ownerUid) {
    results.push({
      status: CHECK_STATUS.error,
      message: `${dbPath} belongs to another user (uid ${stat.uid}), so the agent can't write to it`,
      fix: `ask an admin to chown it to this agent user`,
    });
  }
  results.push(...exposureResults(dbPath, ctx.dirs.data));

  const pending = pendingMigrations(dbPath, shippedMigrations());
  if (pending.length > 0) {
    results.push({
      status: CHECK_STATUS.error,
      message: `${pending.length} migration(s) not applied: ${pending.join(", ")}`,
      fix: "stop the daemon, take a backup, run sycamore database migrate, then start it",
    });
  } else {
    results.push({ status: CHECK_STATUS.ok, message: `${dbPath}, every migration applied` });
  }
  return results;
}

export const databaseGroup: CheckGroup = { name: "Database", run: databaseResults };
