/**
 * Backup snapshots (M52): a timestamped `.tgz` of the mirror, then a prune of
 * snapshots past `[backup].snapshot_max_days`.
 *
 * Snapshots are named `<agent user>-<local timestamp>.tgz`, the naming Zee's
 * `backup-zee.sh` already used, so existing snapshots keep pruning. Ones the
 * agent made carry an `-agent` suffix so an operator can tell them apart.
 *
 * A snapshot archives the mirror as it stands. It refuses when there is no
 * mirror, and warns when the mirror is old, because a snapshot of a stale
 * mirror is a copy of stale data. The caller holds the backup lock.
 */

import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";

import { BACKUP_DEFAULTS, MILLIS_PER_HOUR } from "../constants.js";
import type { ResolvedBackupConfig } from "../config/backup.js";
import { log } from "../lib/log.js";
import { pruneFilesOlderThan } from "../lib/prune-old-files.js";
import type { LastMirrorRecord } from "./mirror.js";

const TAR_BINARY = "tar";
const SNAPSHOT_EXTENSION = ".tgz";
const PARTIAL_PREFIX = ".";
const PARTIAL_SUFFIX = ".partial";
const HOURS_PER_DAY = 24;
/** A mirror older than this gets a warning when it's snapshotted: a nightly mirror plus slack. */
const STALE_MIRROR_WARNING_MS = 26 * MILLIS_PER_HOUR;
const STDERR_TAIL_CHARS = 4000;

export interface SnapshotOptions {
  /** The agent's POSIX user; the snapshot name's prefix. */
  agentUser: string;
  /** True when the agent asked for this snapshot (adds the `-agent` suffix). */
  isAgentMade: boolean;
  /** Injectable clock for tests. */
  now?: Date;
}

export interface SnapshotResult {
  /** File name inside the snapshots dir. */
  name: string;
  path: string;
  /** How old the mirror was when it was archived. */
  mirrorAgeMs: number;
  /** Snapshots removed by the prune that followed. */
  pruned: number;
}

/** What `formatSnapshotTimestamp` produces. */
const SNAPSHOT_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** `YYYY-MM-DD_HH-MM-SS` in local time, as `date +'%Y-%m-%d_%H-%M-%S'` gives. */
export function formatSnapshotTimestamp(date: Date): string {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
  return `${day}_${time}`;
}

export function snapshotName(options: SnapshotOptions, date: Date): string {
  const suffix = options.isAgentMade ? BACKUP_DEFAULTS.AGENT_SNAPSHOT_SUFFIX : "";
  return `${options.agentUser}-${formatSnapshotTimestamp(date)}${suffix}${SNAPSHOT_EXTENSION}`;
}

/**
 * True for a finished snapshot `snapshotName` made for this agent (never a `.partial`). It decides
 * what the prune may delete, so an archive the operator named, or one belonging to a user whose
 * name starts with this one's, doesn't match.
 */
export function isSnapshotName(name: string, agentUser: string): boolean {
  const prefix = `${agentUser}-`;
  const hasAffixes = name.startsWith(prefix) && name.endsWith(SNAPSHOT_EXTENSION);
  const stem = hasAffixes ? name.slice(prefix.length, -SNAPSHOT_EXTENSION.length) : "";
  const suffix = BACKUP_DEFAULTS.AGENT_SNAPSHOT_SUFFIX;
  const timestamp = stem.endsWith(suffix) ? stem.slice(0, -suffix.length) : stem;
  return SNAPSHOT_TIMESTAMP_PATTERN.test(timestamp);
}

/** The last mirror's record, or `undefined` if no mirror has completed. */
export function readLastMirror(config: ResolvedBackupConfig): LastMirrorRecord | undefined {
  const path = join(config.dir, BACKUP_DEFAULTS.LAST_MIRROR_FILENAME);
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<LastMirrorRecord>;
  if (typeof parsed.completedAt !== "string" || typeof parsed.durationMs !== "number") {
    throw new Error(`backup: ${path} is not a valid mirror record`);
  }
  return { completedAt: parsed.completedAt, durationMs: parsed.durationMs };
}

/** Remove partial archives a crashed snapshot left behind. */
function removeLeftoverPartials(snapshotsDir: string): void {
  const partialNames = existsSync(snapshotsDir)
    ? readdirSync(snapshotsDir).filter(
        (name) => name.startsWith(PARTIAL_PREFIX) && name.endsWith(PARTIAL_SUFFIX),
      )
    : [];
  for (const name of partialNames) {
    log.warn("backup: removing a partial snapshot left by an earlier run", { name });
    rmSync(join(snapshotsDir, name), { force: true });
  }
}

function runTar(archivePath: string, mirrorDir: string, members: string[]): Promise<void> {
  const args = ["-czf", archivePath, "-C", mirrorDir, "--", ...members];
  return new Promise((resolve, reject) => {
    const child = spawn(TAR_BINARY, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_CHARS);
    });
    child.on("error", (err) => {
      reject(new Error(`could not run ${TAR_BINARY}: ${err.message}`));
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const reason = signal !== null ? `signal ${signal}` : `exit code ${String(code)}`;
      reject(new Error(`creating the snapshot failed (${reason}): ${stderr.trim()}`));
    });
  });
}

/** Archive the mirror into the snapshots dir, then prune. The caller holds the backup lock. */
export async function runSnapshot(
  config: ResolvedBackupConfig,
  options: SnapshotOptions,
): Promise<SnapshotResult> {
  const now = options.now ?? new Date();
  const lastMirror = readLastMirror(config);
  if (lastMirror === undefined) {
    throw new Error("backup: there is no mirror to snapshot yet. Run a mirror (or a full backup).");
  }
  const mirrorAgeMs = now.getTime() - new Date(lastMirror.completedAt).getTime();
  if (mirrorAgeMs > STALE_MIRROR_WARNING_MS) {
    log.warn("backup: snapshotting a mirror that is more than a day old", {
      mirrorCompletedAt: lastMirror.completedAt,
    });
  }

  const members = config.sources
    .map((source) => source.mirrorName)
    .filter((name) => existsSync(join(config.mirrorDir, name)));
  if (members.length === 0) {
    throw new Error(`backup: the mirror at ${config.mirrorDir} is empty`);
  }

  mkdirSync(config.snapshotsDir, { recursive: true, mode: BACKUP_DEFAULTS.DIR_MODE });
  removeLeftoverPartials(config.snapshotsDir);

  const name = snapshotName(options, now);
  const path = join(config.snapshotsDir, name);
  const partialPath = join(config.snapshotsDir, `${PARTIAL_PREFIX}${name}${PARTIAL_SUFFIX}`);
  try {
    await runTar(partialPath, config.mirrorDir, members);
  } catch (err) {
    rmSync(partialPath, { force: true });
    throw err;
  }
  chmodSync(partialPath, BACKUP_DEFAULTS.FILE_MODE);
  renameSync(partialPath, path);
  log.info("backup: snapshot created", { name });

  const prune = await pruneFilesOlderThan(config.snapshotsDir, {
    retentionHours: config.snapshotMaxDays * HOURS_PER_DAY,
    dryRun: false,
    label: "backup snapshots",
    now: now.toISOString(),
    nameFilter: (candidate) => isSnapshotName(candidate, options.agentUser),
  });

  return { name, path, mirrorAgeMs, pruned: prune.removed };
}
