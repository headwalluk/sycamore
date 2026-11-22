/**
 * Consistent copy of the live SQLite database (M52).
 *
 * Sycamore runs SQLite in WAL mode, so recent commits can sit in
 * `sycamore.sqlite-wal` until a checkpoint. Copying the three files with rsync
 * can capture a state that never existed. SQLite's online backup API copies a
 * consistent snapshot of a live database instead, and needs no `sqlite3` CLI.
 *
 * The copy is written to `<destination>.partial`, switched out of WAL mode,
 * checked, then renamed into place, so a half-written or broken copy never
 * replaces a good one. Out of WAL mode, the copy is one self-contained file:
 * reading it (or tarring it) never grows `-wal`/`-shm` files beside it. The
 * daemon puts WAL back on when it opens a restored copy (`src/db/index.ts`).
 */

import { renameSync, rmSync, statSync } from "node:fs";

import Database from "better-sqlite3";

import { log } from "../lib/log.js";

const PARTIAL_SUFFIX = ".partial";
const QUICK_CHECK_OK = "ok";
const STANDALONE_JOURNAL_MODE = "DELETE";

export interface DatabaseBackupResult {
  /** Where the copy now lives. */
  destination: string;
  bytes: number;
  durationMs: number;
}

/**
 * Make a finished copy standalone (rollback journal, not WAL), then run
 * `PRAGMA quick_check`; throw if SQLite finds a problem.
 */
function finishCopy(path: string): void {
  const copy = new Database(path, { fileMustExist: true });
  try {
    copy.pragma(`journal_mode = ${STANDALONE_JOURNAL_MODE}`);
    const result = copy.pragma("quick_check", { simple: true }) as unknown;
    if (result !== QUICK_CHECK_OK) {
      throw new Error(`database copy ${path} failed quick_check: ${String(result)}`);
    }
  } finally {
    copy.close();
  }
}

/**
 * Copy the SQLite database at `source` to `destination`. The destination's
 * directory must exist. Throws (leaving any previous copy in place) on failure.
 */
export async function backupSqliteDatabase(
  source: string,
  destination: string,
): Promise<DatabaseBackupResult> {
  const startTime = Date.now();
  const partialPath = `${destination}${PARTIAL_SUFFIX}`;
  rmSync(partialPath, { force: true });

  const live = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await live.backup(partialPath);
  } catch (err) {
    rmSync(partialPath, { force: true });
    throw new Error(
      `online backup of ${source} failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    live.close();
  }

  try {
    finishCopy(partialPath);
  } catch (err) {
    rmSync(partialPath, { force: true });
    throw err;
  }

  renameSync(partialPath, destination);
  const bytes = statSync(destination).size;
  const durationMs = Date.now() - startTime;
  log.info("backup: database copied", { source, destination, bytes, durationMs });
  return { destination, bytes, durationMs };
}
