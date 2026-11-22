/**
 * Backup entry points (M52). Each operation takes the backup lock, so two runs
 * (a cron job and the agent's tool, say) never overlap. The lock is try-once:
 * a second run fails loudly rather than queueing behind the first.
 */

import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";

import { BACKUP_DEFAULTS, PERMISSION_BITS_MASK, type DbClient } from "../constants.js";
import type { ResolvedBackupConfig } from "../config/backup.js";
import type { DbConnection } from "../config/parsers.js";
import { log } from "../lib/log.js";
import { acquireProcessLock } from "../lib/process-lock.js";
import { runMirror, type MirrorDeps, type MirrorResult } from "./mirror.js";
import { runSnapshot, type SnapshotOptions, type SnapshotResult } from "./snapshot.js";

export type { MirrorDeps, MirrorResult } from "./mirror.js";
export type { SnapshotOptions, SnapshotResult } from "./snapshot.js";

/**
 * Create the backups dir owner-only, or tighten it if it already exists with
 * looser permissions: it holds the TOML (with provider keys) and the secrets
 * store.
 */
export function ensureBackupDir(config: ResolvedBackupConfig): void {
  if (!existsSync(config.dir)) {
    mkdirSync(config.dir, { recursive: true, mode: BACKUP_DEFAULTS.DIR_MODE });
    chmodSync(config.dir, BACKUP_DEFAULTS.DIR_MODE);
    return;
  }

  const mode = statSync(config.dir).mode & PERMISSION_BITS_MASK;
  if (mode !== BACKUP_DEFAULTS.DIR_MODE) {
    log.warn("backup: tightening the backups dir to owner-only", {
      dir: config.dir,
      was: mode.toString(8),
    });
    chmodSync(config.dir, BACKUP_DEFAULTS.DIR_MODE);
  }
}

/** Run `operation` under the backup lock, or throw if another backup holds it. */
async function withBackupLock<T>(
  config: ResolvedBackupConfig,
  holder: string,
  operation: () => Promise<T>,
): Promise<T> {
  ensureBackupDir(config);
  const release = await acquireProcessLock(config.lockPath, {
    holder,
    staleMs: BACKUP_DEFAULTS.LOCK_STALE_MS,
  });
  if (release === null) {
    throw new Error(`another backup is already running (lock: ${config.lockPath})`);
  }
  try {
    return await operation();
  } finally {
    release();
  }
}

/** Copy the database and rsync every backed-up directory into the mirror. */
export async function backupMirror(
  config: ResolvedBackupConfig,
  deps: MirrorDeps,
  holder: string,
): Promise<MirrorResult> {
  return withBackupLock(config, holder, () => runMirror(config, deps));
}

/**
 * The mirror's dependencies, from the database config. Shared by the CLI, the
 * housekeeping target and the agent's tool.
 */
export function buildMirrorDeps(database: {
  client: DbClient;
  connection: DbConnection;
}): MirrorDeps {
  const sqlitePath =
    typeof database.connection === "object" ? database.connection.filename : undefined;
  return { database: { client: database.client, sqlitePath } };
}

/** Archive the current mirror into a timestamped snapshot, then prune old ones. */
export async function backupSnapshot(
  config: ResolvedBackupConfig,
  options: SnapshotOptions,
  holder: string,
): Promise<SnapshotResult> {
  return withBackupLock(config, holder, () => runSnapshot(config, options));
}

export interface FullBackupResult {
  mirror: MirrorResult;
  snapshot: SnapshotResult;
}

/** Mirror, then snapshot, under one hold of the backup lock. */
export async function backupFull(
  config: ResolvedBackupConfig,
  deps: MirrorDeps,
  options: SnapshotOptions,
  holder: string,
): Promise<FullBackupResult> {
  return withBackupLock(config, holder, async () => {
    const mirror = await runMirror(config, deps);
    const snapshot = await runSnapshot(config, options);
    return { mirror, snapshot };
  });
}
