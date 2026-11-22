/**
 * The `backup` housekeeping target (M52): a full backup (mirror, then
 * snapshot) on the housekeeping timer. Deterministic, no model call.
 *
 * It runs only when listed in `[housekeeping].targets` and `[backup].dir` is
 * set; listing it without `dir` is refused when the TOML is parsed. The
 * housekeeping CLI runs it before any other target, so the night's backup is
 * taken before anything is rewritten or pruned, and a tidy that crashes can't
 * stop it.
 */

import { MILLIS_PER_HOUR } from "../constants.js";
import type { ResolvedBackupConfig } from "../config/backup.js";
import { backupFull, type MirrorDeps } from "./index.js";
import { getBackupStatus } from "./status.js";

const HOUSEKEEPING_HOLDER = "housekeeping";

function requireConfig(config: ResolvedBackupConfig | undefined): ResolvedBackupConfig {
  if (config === undefined) {
    throw new Error("the backup target needs [backup] dir to be set in sycamore.toml");
  }
  return config;
}

/** The dry-run line: what would happen, and how stale the current backup is. */
export function describeBackupTarget(
  config: ResolvedBackupConfig | undefined,
  agentUser: string,
): string {
  const resolved = requireConfig(config);
  const status = getBackupStatus(resolved, agentUser);
  const lastMirror =
    status.lastMirror === undefined
      ? "no mirror yet"
      : `last mirror ${Math.round(status.lastMirror.ageMs / MILLIS_PER_HOUR)}h ago`;
  return `backup: would run a full backup into ${resolved.dir} (${lastMirror}, ${status.snapshots.count} snapshot(s))`;
}

/** Run the full backup; returns a one-line summary. Throws on failure. */
export async function runBackupTarget(
  config: ResolvedBackupConfig | undefined,
  deps: MirrorDeps,
  agentUser: string,
): Promise<string> {
  const resolved = requireConfig(config);
  const result = await backupFull(
    resolved,
    deps,
    { agentUser, isAgentMade: false },
    HOUSEKEEPING_HOLDER,
  );
  const pruned = result.snapshot.pruned > 0 ? `, pruned ${result.snapshot.pruned}` : "";
  return `backup: mirrored ${result.mirror.sources.length} dir(s) and created ${result.snapshot.name}${pruned}`;
}
