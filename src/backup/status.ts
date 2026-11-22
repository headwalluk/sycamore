/**
 * Backup status (M52): how old the last mirror and the newest snapshot are.
 * Read by `sycamore backup status` (and so by any monitor that calls it) and
 * by the agent's `backup_create` tool, which reports the newest snapshot's age.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { ResolvedBackupConfig } from "../config/backup.js";
import { isSnapshotName, readLastMirror } from "./snapshot.js";

export interface SnapshotInfo {
  name: string;
  /** When the archive was written (its mtime), UTC ISO. */
  createdAt: string;
  ageMs: number;
  bytes: number;
}

export interface BackupStatus {
  dir: string;
  lastMirror:
    | {
        completedAt: string;
        durationMs: number;
        ageMs: number;
      }
    | undefined;
  snapshots: {
    count: number;
    totalBytes: number;
    newest: SnapshotInfo | undefined;
  };
}

function listSnapshots(config: ResolvedBackupConfig, agentUser: string, now: Date): SnapshotInfo[] {
  if (!existsSync(config.snapshotsDir)) return [];
  return readdirSync(config.snapshotsDir)
    .filter((name) => isSnapshotName(name, agentUser))
    .map((name) => {
      const info = statSync(join(config.snapshotsDir, name));
      return {
        name,
        createdAt: info.mtime.toISOString(),
        ageMs: now.getTime() - info.mtimeMs,
        bytes: info.size,
      };
    });
}

export function getBackupStatus(
  config: ResolvedBackupConfig,
  agentUser: string,
  now: Date = new Date(),
): BackupStatus {
  const record = readLastMirror(config);
  const lastMirror =
    record === undefined
      ? undefined
      : {
          completedAt: record.completedAt,
          durationMs: record.durationMs,
          ageMs: now.getTime() - new Date(record.completedAt).getTime(),
        };

  const snapshots = listSnapshots(config, agentUser, now);
  const newest = snapshots.reduce<SnapshotInfo | undefined>(
    (latest, candidate) =>
      latest === undefined || candidate.ageMs < latest.ageMs ? candidate : latest,
    undefined,
  );
  const totalBytes = snapshots.reduce((sum, snapshot) => sum + snapshot.bytes, 0);

  return {
    dir: config.dir,
    lastMirror,
    snapshots: { count: snapshots.length, totalBytes, newest },
  };
}
