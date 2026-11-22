/**
 * The `tempfiles` housekeeping target: delete editor backups (`file~`,
 * `#file#`) in the agent's own directories once they're older than the
 * retention window. Deterministic, no model call. Every deletion is logged by
 * path, so the log answers "where did my backup go?".
 *
 * Finding them is src/lib/editor-leftovers.ts, shared with `sycamore doctor`.
 */

import { unlink } from "node:fs/promises";
import type { SycamoreDirectories } from "../directories.js";
import {
  editorLeftoverRoots,
  findEditorLeftovers,
  type EditorLeftover,
} from "./editor-leftovers.js";
import { log } from "./log.js";

const MILLIS_PER_HOUR = 60 * 60 * 1000;

export interface EditorLeftoverPruneOptions {
  retentionHours: number;
  dryRun: boolean;
  /** Injectable clock (ISO-8601); defaults to now. */
  now?: string;
}

export interface EditorLeftoverPruneResult {
  /** Leftovers old enough to delete (deleted, unless this was a dry run). */
  eligible: EditorLeftover[];
  /** Leftovers too recent to touch yet. */
  tooRecent: number;
  removed: number;
  bytesFreed: number;
}

export async function pruneEditorLeftovers(
  dirs: SycamoreDirectories,
  opts: EditorLeftoverPruneOptions,
): Promise<EditorLeftoverPruneResult> {
  const cutoffMs =
    new Date(opts.now ?? new Date().toISOString()).getTime() -
    opts.retentionHours * MILLIS_PER_HOUR;
  const leftovers = findEditorLeftovers(editorLeftoverRoots(dirs), [dirs.data]);
  const eligible = leftovers.filter((leftover) => leftover.mtimeMs < cutoffMs);
  const result: EditorLeftoverPruneResult = {
    eligible,
    tooRecent: leftovers.length - eligible.length,
    removed: 0,
    bytesFreed: 0,
  };
  if (opts.dryRun) return result;

  for (const leftover of eligible) {
    try {
      await unlink(leftover.path);
      result.removed += 1;
      result.bytesFreed += leftover.size;
      log.info("tempfiles: deleted editor backup", { path: leftover.path });
    } catch (err) {
      log.warn("tempfiles: could not delete editor backup, leaving it", {
        path: leftover.path,
        error: err,
      });
    }
  }
  log.info("prune: tempfiles", {
    removed: result.removed,
    tooRecent: result.tooRecent,
    bytesFreed: result.bytesFreed,
    retentionHours: opts.retentionHours,
  });
  return result;
}
