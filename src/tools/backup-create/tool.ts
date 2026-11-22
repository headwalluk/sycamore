/**
 * `backup_create` — take a backup now (M52).
 *
 * `mirror` (the default) refreshes the live mirror: the database copy plus an
 * rsync of every backed-up directory. `full` is a mirror followed by a
 * snapshot, for when someone explicitly asks for a full backup. One tool with
 * a mode, rather than two similar tools, so the model fills in a parameter
 * with a safe default instead of choosing between names.
 */

import { createBackupForAgent, type AgentBackupResult } from "../../backup/agent-access.js";
import { backupToolError, type BackupToolDeps } from "../backup-common.js";
import type { Tool, ToolResult } from "../types.js";

export const BACKUP_CREATE_TOOL = "backup_create";

const MILLIS_PER_SECOND = 1000;

export interface BackupCreateInput {
  mode?: "mirror" | "full";
  even_if_recent?: boolean;
}

export function formatCreateResult(result: AgentBackupResult): string {
  const seconds = Math.round(result.durationMs / MILLIS_PER_SECOND);
  const skipped =
    result.skipped.length > 0
      ? ` Skipped (not present): ${result.skipped.map((name) => `~/${name}`).join(", ")}.`
      : "";
  if (result.mode === "mirror") {
    return `Mirror updated in ${seconds}s.${skipped}`;
  }
  return `Full backup done in ${seconds}s: mirror updated and snapshot ${String(result.snapshotName)} created.${skipped}`;
}

export function createBackupCreateTool(deps: BackupToolDeps): Tool<BackupCreateInput, string> {
  return {
    name: BACKUP_CREATE_TOOL,
    description:
      'Take a backup now. mode "mirror" (the default) refreshes the backup mirror: use it ' +
      "before a risky edit to your helpers or projects, so there's a copy to restore from. " +
      'mode "full" is a mirror followed by a timestamped snapshot archive: use it only when ' +
      "someone explicitly asks for a full backup or a snapshot. Don't mirror after you notice " +
      "a mistake: restore first, because a mirror overwrites the good copy.",
    input_schema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["mirror", "full"],
          description:
            'Default "mirror". "full" only when a full backup or snapshot was asked for.',
        },
        even_if_recent: {
          type: "boolean",
          description:
            "A full backup is refused within an hour of the last snapshot. Set true only when " +
            "the person has asked again for a full backup after being told that.",
        },
      },
      required: [],
    },
    category: "system",
    capability_tags: ["reads_filesystem", "writes_filesystem"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration"],
    timeout_seconds: 1800,
    cost_hint: "expensive",
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return {
        name: this.name,
        description: this.description,
        input_schema: this.input_schema,
      };
    },

    async handler(input: BackupCreateInput): Promise<ToolResult<string>> {
      try {
        const result = await createBackupForAgent(deps.config, deps.mirrorDeps, {
          mode: input.mode ?? "mirror",
          isRepeatRequested: input.even_if_recent === true,
          agentUser: deps.agentUser,
        });
        return {
          success: true,
          content: formatCreateResult(result),
          side_effects: [{ kind: "backup_created", detail: result.mode }],
        };
      } catch (err) {
        return backupToolError(BACKUP_CREATE_TOOL, err);
      }
    },
  };
}
