/**
 * Backup commands (M52).
 *
 *   sycamore backup mirror           — copy the database and rsync the agent's dirs into the mirror
 *   sycamore backup snapshot         — archive the current mirror, then prune old snapshots
 *   sycamore backup full             — mirror, then snapshot
 *   sycamore backup status [--json]  — how old the mirror and newest snapshot are
 *
 * Configured by `[backup]` in sycamore.toml; every command refuses when
 * `[backup] dir` is unset. Errors go to stderr with a non-zero exit, so a
 * crontab line that sends stdout to /dev/null still gets cron's failure email.
 */

import { userInfo } from "node:os";
import { Command } from "commander";

import { config } from "../../config/index.js";
import type { ResolvedBackupConfig } from "../../config/backup.js";
import {
  backupFull,
  backupMirror,
  backupSnapshot,
  buildMirrorDeps,
  type MirrorDeps,
  type MirrorResult,
  type SnapshotResult,
} from "../../backup/index.js";
import { getBackupStatus, type BackupStatus } from "../../backup/status.js";
import { formatIsoAsLocal } from "../../lib/local-time.js";

const CLI_HOLDER = "cli";
const MILLIS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const BYTES_PER_KIB = 1024;
const SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"];

/** The backup config, or a clear refusal when backups are off. */
function requireBackupConfig(): ResolvedBackupConfig {
  if (config.backup === undefined) {
    throw new Error(
      'Backups are off: [backup] dir is not set in sycamore.toml. Set it (e.g. dir = "~/backups") to turn them on.',
    );
  }
  return config.backup;
}

function mirrorDeps(): MirrorDeps {
  return buildMirrorDeps(config.db);
}

function agentUser(): string {
  return userInfo().username;
}

/** Run a command body, turning a throw into a stderr message and exit 1. */
async function runCommand(body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / MILLIS_PER_SECOND);
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s`;
  const minutes = Math.round(seconds / SECONDS_PER_MINUTE);
  if (minutes < MINUTES_PER_HOUR) return `${minutes}m`;
  const hours = Math.round(minutes / MINUTES_PER_HOUR);
  if (hours < HOURS_PER_DAY) return `${hours}h`;
  return `${Math.round(hours / HOURS_PER_DAY)}d`;
}

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unitIndex = 0;
  while (value >= BYTES_PER_KIB && unitIndex < SIZE_UNITS.length - 1) {
    value /= BYTES_PER_KIB;
    unitIndex += 1;
  }
  const rounded = unitIndex === 0 ? String(value) : value.toFixed(1);
  return `${rounded} ${SIZE_UNITS[unitIndex]}`;
}

function printMirror(result: MirrorResult): void {
  console.log(`Mirror complete in ${formatDuration(result.durationMs)}.`);
  console.log(`  database  ${formatBytes(result.database.bytes)}`);
  for (const source of result.sources) {
    console.log(`  ${source.mirrorName}  (${formatDuration(source.durationMs)})`);
  }
  for (const mirrorName of result.skipped) {
    console.log(`  ${mirrorName}  skipped: does not exist`);
  }
}

function printSnapshot(result: SnapshotResult): void {
  console.log(`Snapshot created: ${result.name}`);
  if (result.pruned > 0) {
    console.log(`  pruned ${result.pruned} old snapshot(s)`);
  }
}

export function formatStatus(status: BackupStatus): string[] {
  const lines = [`Backups dir: ${status.dir}`];

  if (status.lastMirror === undefined) {
    lines.push("Mirror:      none yet");
  } else {
    const when = formatIsoAsLocal(status.lastMirror.completedAt);
    lines.push(
      `Mirror:      ${when} (${formatDuration(status.lastMirror.ageMs)} ago), ` +
        `took ${formatDuration(status.lastMirror.durationMs)}`,
    );
  }

  const newest = status.snapshots.newest;
  if (newest === undefined) {
    lines.push("Snapshots:   none yet");
  } else {
    lines.push(
      `Snapshots:   ${status.snapshots.count}, ${formatBytes(status.snapshots.totalBytes)} in total`,
    );
    lines.push(`Newest:      ${newest.name} (${formatDuration(newest.ageMs)} ago)`);
  }
  return lines;
}

export function registerBackupCommands(program: Command): void {
  const cmd = program
    .command("backup")
    .description("Back up the agent: a live mirror plus timestamped snapshots");

  cmd
    .command("mirror")
    .description("Copy the database and rsync the agent's directories into the mirror")
    .action(async () => {
      await runCommand(async () => {
        const result = await backupMirror(requireBackupConfig(), mirrorDeps(), CLI_HOLDER);
        printMirror(result);
      });
    });

  cmd
    .command("snapshot")
    .description("Archive the current mirror as a timestamped .tgz, then prune old snapshots")
    .action(async () => {
      await runCommand(async () => {
        const result = await backupSnapshot(
          requireBackupConfig(),
          { agentUser: agentUser(), isAgentMade: false },
          CLI_HOLDER,
        );
        printSnapshot(result);
      });
    });

  cmd
    .command("full")
    .description("Mirror, then snapshot")
    .action(async () => {
      await runCommand(async () => {
        const result = await backupFull(
          requireBackupConfig(),
          mirrorDeps(),
          { agentUser: agentUser(), isAgentMade: false },
          CLI_HOLDER,
        );
        printMirror(result.mirror);
        printSnapshot(result.snapshot);
      });
    });

  cmd
    .command("status")
    .description("Show how old the last mirror and the newest snapshot are")
    .option("--json", "print machine-readable JSON")
    .action(async (opts: { json?: boolean }) => {
      await runCommand(async () => {
        const status = getBackupStatus(requireBackupConfig(), agentUser());
        if (opts.json) {
          console.log(JSON.stringify(status, null, 2));
          return;
        }
        for (const line of formatStatus(status)) console.log(line);
      });
    });
}
