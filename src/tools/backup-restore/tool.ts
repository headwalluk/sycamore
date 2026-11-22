/**
 * `backup_restore` — put one file back from the backup mirror (M52).
 *
 * Restores a single file in the agent's workspace directories (helpers,
 * projects, `[backup].extra_dirs`) from the mirror. The file it overwrites is
 * copied into the backups `restores/` directory first, so a bad restore can be
 * undone too. Never the Sycamore directory, never the database. See
 * `src/backup/agent-access.ts` and docs/backup.md.
 */

import { restoreFromMirror, type RestoreResult } from "../../backup/agent-access.js";
import { backupToolError, type BackupToolDeps } from "../backup-common.js";
import type { Tool, ToolResult } from "../types.js";

export const BACKUP_RESTORE_TOOL = "backup_restore";

export interface BackupRestoreInput {
  path: string;
}

export function formatRestoreResult(result: RestoreResult): string {
  if (result.wasAlreadyIdentical) {
    return `${result.path} already matches the backed-up copy. Nothing was changed.`;
  }
  const saved =
    result.savedCurrentTo === undefined
      ? "There was no live file to replace."
      : `The file it replaced was saved to ${result.savedCurrentTo}.`;
  return `Restored ${result.path} from the backup mirror. ${saved}`;
}

export function createBackupRestoreTool(deps: BackupToolDeps): Tool<BackupRestoreInput, string> {
  return {
    name: BACKUP_RESTORE_TOOL,
    description:
      "Restore one file from the backup mirror to its original place, in your helpers, " +
      "projects or other backed-up work directories. Use backup_search first to find it and " +
      "check it's the copy you want. The file being replaced is saved under the backups " +
      "restores/ directory first. One file per call. Sycamore's own files (memory, config, " +
      "the database) can't be restored with this tool.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "The file's full live path, e.g. ~/helpers/socials/socials.py.",
        },
      },
      required: ["path"],
    },
    category: "system",
    capability_tags: ["reads_filesystem", "writes_filesystem"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration"],
    timeout_seconds: 60,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return {
        name: this.name,
        description: this.description,
        input_schema: this.input_schema,
      };
    },

    async handler(input: BackupRestoreInput): Promise<ToolResult<string>> {
      try {
        const result = await restoreFromMirror(deps.config, input.path, {
          sqlitePath: deps.mirrorDeps.database.sqlitePath,
        });
        return {
          success: true,
          content: formatRestoreResult(result),
          ...(!result.wasAlreadyIdentical && {
            side_effects: [{ kind: "file_restored", detail: result.path }],
          }),
        };
      } catch (err) {
        return backupToolError(BACKUP_RESTORE_TOOL, err);
      }
    },
  };
}
