/**
 * Shared plumbing for the agent's backup tools (M52): `backup_search`,
 * `backup_restore` and `backup_create`. The logic lives in
 * `src/backup/agent-access.ts`; the tools are thin wrappers that never throw.
 */

import type { ResolvedBackupConfig } from "../config/backup.js";
import type { MirrorDeps } from "../backup/index.js";
import { BackupAccessError } from "../backup/agent-access.js";
import { log } from "../lib/log.js";
import type { ToolResult } from "./types.js";

export interface BackupToolDeps {
  config: ResolvedBackupConfig;
  mirrorDeps: MirrorDeps;
  /** The agent's POSIX user: the snapshot name prefix. */
  agentUser: string;
}

/** Turn a failure into a tool error. Refusals keep their code; anything else is logged. */
export function backupToolError(toolName: string, err: unknown): ToolResult<string> {
  if (err instanceof BackupAccessError) {
    return { success: false, content: "", error: { code: err.code, message: err.message } };
  }
  const message = err instanceof Error ? err.message : String(err);
  log.error(`${toolName}: failed`, { error: message });
  return { success: false, content: "", error: { code: "backup_failed", message } };
}
