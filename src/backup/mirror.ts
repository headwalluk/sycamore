/**
 * The backup mirror (M52): a live copy of the agent's directories under
 * `[backup].dir/mirror`, laid out by `$HOME`-relative path.
 *
 * Order matters:
 *
 *   1. The online database backup writes a consistent copy straight into the
 *      mirror. It runs first so that a failure leaves the rest of the mirror
 *      untouched.
 *   2. rsync mirrors each source. The live database files are excluded from the
 *      copy and protected from deletion, so step 1's copy survives. The
 *      dream/housekeeping lockfile is never copied either: the mirror holds
 *      that lock itself (below), so every mirror would otherwise carry one,
 *      and a restored `dream.lock` stops the dream until someone deletes it.
 *
 * Sources that hold files the dream and housekeeping rewrite (the Sycamore
 * root, memory, the address book) are mirrored under the dream/housekeeping
 * lock, so a backup never catches `core.md` mid-rewrite. The rest are mirrored
 * outside it, so a slow projects sync never holds up a dream.
 *
 * The caller holds the backup lock (see `./index.ts`).
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { BACKUP_DEFAULTS, type DbClient } from "../constants.js";
import { isPathInside, type BackupSource, type ResolvedBackupConfig } from "../config/backup.js";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { log } from "../lib/log.js";
import { acquireProcessLock } from "../lib/process-lock.js";
import { backupSqliteDatabase, type DatabaseBackupResult } from "./database.js";
import { runRsync } from "./rsync.js";

/** SQLite keeps these alongside the main file in WAL mode. */
const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm"];

export interface MirrorDeps {
  database: {
    client: DbClient;
    /** The live SQLite file. Required when `client` is `better-sqlite3`. */
    sqlitePath?: string;
  };
  /** Overrides for tests. */
  memoryLockWaitMs?: number;
  memoryLockStaleMs?: number;
}

export interface MirroredSource {
  mirrorName: string;
  durationMs: number;
}

export interface MirrorResult {
  startedAt: string;
  completedAt: string;
  durationMs: number;
  database: DatabaseBackupResult;
  sources: MirroredSource[];
  /** Backed-up directories that didn't exist, by mirror name. */
  skipped: string[];
}

/** What `sycamore backup status` reads back. */
export interface LastMirrorRecord {
  completedAt: string;
  durationMs: number;
}

/** True when a source contains anything the dream or housekeeping rewrites. */
function holdsMemoryFiles(source: BackupSource, memoryLockedPaths: string[]): boolean {
  return memoryLockedPaths.some((path) => isPathInside(path, source.path));
}

/**
 * The live SQLite file, checked against the mirror layout. It must sit inside
 * a backed-up source, so its copy lands where a restore expects it.
 */
function resolveSqlitePath(config: ResolvedBackupConfig, deps: MirrorDeps): string {
  if (deps.database.client !== "better-sqlite3") {
    throw new Error(
      `backup supports SQLite only; this node uses ${deps.database.client}. ` +
        "Back its database up with the database's own tools.",
    );
  }
  const sqlitePath = deps.database.sqlitePath;
  if (sqlitePath === undefined) {
    throw new Error("backup: the SQLite database path is not known");
  }
  const isInsideASource = config.sources.some((source) => isPathInside(sqlitePath, source.path));
  if (!isInsideASource) {
    throw new Error(
      `backup: the database ${sqlitePath} is not inside any backed-up directory. ` +
        "Add its directory to [backup] extra_dirs.",
    );
  }
  return sqlitePath;
}

/**
 * The fixed rsync rules for `source`, which an operator's `[backup] excludes`
 * can't override: keep the mirror's copy of the database's main file, skip
 * the live `-wal`/`-shm` files, skip the dream/housekeeping lockfile, and
 * skip the attachment store (M59).
 */
function sycamoreFilterPaths(
  source: BackupSource,
  sqlitePath: string,
  memoryLockPath: string,
  attachmentsPath: string,
): { protectedPaths: string[]; skippedPaths: string[] } {
  const protectedPaths: string[] = [];
  const skippedPaths: string[] = [];

  if (isPathInside(sqlitePath, source.path)) {
    const relativePath = relative(source.path, sqlitePath);
    protectedPaths.push(relativePath);
    skippedPaths.push(...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${relativePath}${suffix}`));
  }
  if (isPathInside(memoryLockPath, source.path)) {
    skippedPaths.push(relative(source.path, memoryLockPath));
  }
  if (isPathInside(attachmentsPath, source.path)) {
    skippedPaths.push(relative(source.path, attachmentsPath));
  }
  return { protectedPaths, skippedPaths };
}

async function mirrorSource(
  source: BackupSource,
  config: ResolvedBackupConfig,
  sqlitePath: string,
): Promise<MirroredSource> {
  const startTime = Date.now();
  const destination = join(config.mirrorDir, source.mirrorName);
  mkdirSync(destination, { recursive: true });
  await runRsync({
    source: source.path,
    destination,
    excludes: config.excludes,
    ...sycamoreFilterPaths(source, sqlitePath, config.memoryLockPath, config.attachmentsPath),
  });
  const durationMs = Date.now() - startTime;
  log.info("backup: mirrored", { source: source.path, durationMs });
  return { mirrorName: source.mirrorName, durationMs };
}

/**
 * Mirror the sources that hold memory files, all under one acquisition of the
 * dream/housekeeping lock.
 */
async function mirrorUnderMemoryLock(
  sources: BackupSource[],
  config: ResolvedBackupConfig,
  deps: MirrorDeps,
  sqlitePath: string,
): Promise<MirroredSource[]> {
  if (sources.length === 0) return [];

  const release = await acquireProcessLock(config.memoryLockPath, {
    holder: "backup",
    waitMs: deps.memoryLockWaitMs ?? BACKUP_DEFAULTS.MEMORY_LOCK_WAIT_MS,
    staleMs: deps.memoryLockStaleMs ?? BACKUP_DEFAULTS.MEMORY_LOCK_STALE_MS,
  });
  if (release === null) {
    throw new Error(
      "backup: a dream or housekeeping run held the memory lock for too long; " +
        "the Sycamore directory was not mirrored. Try again later.",
    );
  }

  try {
    const mirrored: MirroredSource[] = [];
    for (const source of sources) {
      mirrored.push(await mirrorSource(source, config, sqlitePath));
    }
    return mirrored;
  } finally {
    release();
  }
}

/** Mirror the database and every source. The caller holds the backup lock. */
export async function runMirror(
  config: ResolvedBackupConfig,
  deps: MirrorDeps,
): Promise<MirrorResult> {
  const startTime = Date.now();
  const startedAt = new Date(startTime).toISOString();
  const sqlitePath = resolveSqlitePath(config, deps);

  const databaseCopyPath = join(config.mirrorDir, relative(config.home, sqlitePath));
  mkdirSync(dirname(databaseCopyPath), { recursive: true });
  const database = await backupSqliteDatabase(sqlitePath, databaseCopyPath);

  // A directory that doesn't exist yet (a new agent with no projects) is
  // skipped, visibly. Its old copy, if any, stays in the mirror.
  const presentSources = config.sources.filter((source) => existsSync(source.path));
  const skipped = config.sources
    .filter((source) => !existsSync(source.path))
    .map((source) => source.mirrorName);
  for (const mirrorName of skipped) {
    log.warn("backup: skipping a backed-up directory that does not exist", { mirrorName });
  }

  const lockedSources = presentSources.filter((source) =>
    holdsMemoryFiles(source, config.memoryLockedPaths),
  );
  const otherSources = presentSources.filter(
    (source) => !holdsMemoryFiles(source, config.memoryLockedPaths),
  );

  const sources = await mirrorUnderMemoryLock(lockedSources, config, deps, sqlitePath);
  for (const source of otherSources) {
    sources.push(await mirrorSource(source, config, sqlitePath));
  }

  const completedTime = Date.now();
  const result: MirrorResult = {
    startedAt,
    completedAt: new Date(completedTime).toISOString(),
    durationMs: completedTime - startTime,
    database,
    sources,
    skipped,
  };

  const record: LastMirrorRecord = {
    completedAt: result.completedAt,
    durationMs: result.durationMs,
  };
  atomicWriteFileSync(
    join(config.dir, BACKUP_DEFAULTS.LAST_MIRROR_FILENAME),
    `${JSON.stringify(record, null, 2)}\n`,
    { mode: BACKUP_DEFAULTS.FILE_MODE },
  );

  log.info("backup: mirror complete", {
    durationMs: result.durationMs,
    sources: sources.length,
  });
  return result;
}
