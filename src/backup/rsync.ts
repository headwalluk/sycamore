/**
 * rsync runner for the backup mirror (M52).
 *
 * One call mirrors one source directory: `rsync -a --delete --delete-excluded`
 * with the configured excludes, so the mirror is a true reflection of the
 * source and any excluded junk already sitting in the mirror is purged. The
 * database files get special filter rules (see `buildFilterArgs`).
 */

import { spawn } from "node:child_process";

import { BACKUP_DEFAULTS } from "../constants.js";
import { log } from "../lib/log.js";

/**
 * rsync exit code 24: "some files vanished before they could be transferred".
 * Normal when mirroring a live agent (a shell-output buffer or a capture is
 * reaped mid-run), so it is logged rather than treated as a failure.
 */
const RSYNC_EXIT_FILES_VANISHED = 24;

/** Keep only the tail of rsync's stderr for error messages and logs. */
const STDERR_TAIL_CHARS = 4000;

export interface RsyncJob {
  /** Absolute source directory. */
  source: string;
  /** Absolute destination directory inside the mirror. */
  destination: string;
  /** rsync exclude patterns. */
  excludes: string[];
  /**
   * Paths relative to `source` that rsync must neither copy nor delete from
   * the destination: the live database, whose consistent copy was written
   * into the mirror by the online backup.
   */
  protectedPaths: string[];
  /**
   * Paths relative to `source` that rsync must not copy, and removes from the
   * destination: the live database's `-wal` and `-shm` files, and the
   * dream/housekeeping lockfile.
   */
  skippedPaths: string[];
}

/**
 * Filter rules, in order (rsync uses the first rule that matches):
 *
 *   - `P /<path>` protects the mirror's database copy from deletion, which
 *     `--delete-excluded` would otherwise do;
 *   - `- /<path>` stops rsync copying the live file over it (and, for the
 *     skipped paths, lets `--delete-excluded` clear any stale copy);
 *   - then the ordinary excludes.
 *
 * Database paths are anchored with a leading `/` so they match only at that
 * exact place under the source, never a same-named file elsewhere.
 */
export function buildFilterArgs(
  job: Pick<RsyncJob, "excludes" | "protectedPaths" | "skippedPaths">,
): string[] {
  const args: string[] = [];
  for (const path of job.protectedPaths) {
    args.push(`--filter=P /${path}`);
    args.push(`--filter=- /${path}`);
  }
  for (const path of job.skippedPaths) {
    args.push(`--filter=- /${path}`);
  }
  for (const pattern of job.excludes) {
    args.push(`--exclude=${pattern}`);
  }
  return args;
}

/** Mirror one directory. Resolves on success; throws with rsync's stderr on failure. */
export function runRsync(job: RsyncJob): Promise<void> {
  // Trailing slashes: copy the source's contents into the destination, rather
  // than creating source's basename inside it.
  const args = [
    "-a",
    "--delete",
    "--delete-excluded",
    ...buildFilterArgs(job),
    `${job.source}/`,
    `${job.destination}/`,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(BACKUP_DEFAULTS.RSYNC_BINARY, args, {
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_CHARS);
    });

    child.on("error", (err) => {
      reject(new Error(`could not run ${BACKUP_DEFAULTS.RSYNC_BINARY}: ${err.message}`));
    });

    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      if (code === RSYNC_EXIT_FILES_VANISHED) {
        log.warn("backup: some files vanished while mirroring; the rest were copied", {
          source: job.source,
          stderr: stderr.trim(),
        });
        resolve();
        return;
      }
      const reason = signal !== null ? `signal ${signal}` : `exit code ${String(code)}`;
      reject(new Error(`rsync of ${job.source} failed (${reason}): ${stderr.trim()}`));
    });
  });
}
