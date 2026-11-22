/**
 * Delete the files in one directory that are older than a retention window.
 *
 * The deterministic core of the file-based housekeeping sweeps
 * (`shell_output`, `captures`): no model call, age by mtime, top-level files
 * only (subdirectories are left alone), a dry-run preview, and every skip or
 * failure logged rather than swallowed. A missing directory is simply empty.
 */

import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { log } from "./log.js";

const MILLIS_PER_HOUR = 60 * 60 * 1000;

export interface FilePruneOptions {
  retentionHours: number;
  dryRun: boolean;
  /** Injectable clock (ISO-8601); defaults to now. */
  now?: string;
  /** Names the sweep in its log lines, e.g. "shell output". */
  label: string;
  /** Only consider files whose name passes this test. Default: every file. */
  nameFilter?: (name: string) => boolean;
}

export interface FilePruneResult {
  /** Files older than the cutoff. */
  eligible: number;
  /** Files actually removed (0 on a dry run). */
  removed: number;
  /** Bytes reclaimed (0 on a dry run). */
  bytesFreed: number;
}

export async function pruneFilesOlderThan(
  dir: string,
  opts: FilePruneOptions,
): Promise<FilePruneResult> {
  const cutoffMs =
    new Date(opts.now ?? new Date().toISOString()).getTime() -
    opts.retentionHours * MILLIS_PER_HOUR;

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { eligible: 0, removed: 0, bytesFreed: 0 };
    }
    throw err;
  }

  const result: FilePruneResult = { eligible: 0, removed: 0, bytesFreed: 0 };
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const isSelected = opts.nameFilter === undefined || opts.nameFilter(entry.name);
    if (!isSelected) continue;
    const path = join(dir, entry.name);
    let info;
    try {
      info = await stat(path);
    } catch (err) {
      log.warn(`${opts.label} prune: could not stat file, skipping`, { path, error: err });
      continue;
    }
    if (info.mtimeMs >= cutoffMs) continue;

    result.eligible += 1;
    if (opts.dryRun) continue;

    try {
      await unlink(path);
      result.removed += 1;
      result.bytesFreed += info.size;
    } catch (err) {
      log.warn(`${opts.label} prune: could not remove file, leaving it`, { path, error: err });
    }
  }

  log.info(opts.dryRun ? `prune: ${opts.label} (preview)` : `prune: ${opts.label}`, {
    dir,
    eligible: result.eligible,
    removed: result.removed,
    bytesFreed: result.bytesFreed,
    retentionHours: opts.retentionHours,
  });
  return result;
}
