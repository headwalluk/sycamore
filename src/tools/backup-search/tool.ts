/**
 * `backup_search` — find files in the backup mirror (M52).
 *
 * Searches the mirror's copies of the agent's workspace directories (helpers,
 * projects, `[backup].extra_dirs`) and says how each copy compares with the
 * live file. Read-only. Never reaches the Sycamore directory. See
 * `src/backup/agent-access.ts` and docs/backup.md.
 */

import { searchMirror, SEARCH_RESULT_LIMIT, type SearchResult } from "../../backup/agent-access.js";
import { formatIsoAsLocal } from "../../lib/local-time.js";
import { backupToolError, type BackupToolDeps } from "../backup-common.js";
import type { Tool, ToolResult } from "../types.js";

export const BACKUP_SEARCH_TOOL = "backup_search";

export interface BackupSearchInput {
  query: string;
}

const LIVE_LABELS = {
  identical: "same as live",
  different: "live file differs",
  missing: "live file missing",
} as const;

export function formatSearchResult(result: SearchResult, query: string): string {
  const lines: string[] = [];
  lines.push(
    result.mirrorCompletedAt === undefined
      ? "The mirror has never run, so there is nothing to search yet."
      : `Mirror last updated ${formatIsoAsLocal(result.mirrorCompletedAt)}.`,
  );
  if (result.matches.length === 0) {
    lines.push(`No files in the mirror match "${query}".`);
    return lines.join("\n");
  }
  for (const match of result.matches) {
    const modified = formatIsoAsLocal(match.modifiedAt);
    lines.push(`~/${match.path}  ${match.bytes} bytes, ${modified}, ${LIVE_LABELS[match.live]}`);
  }
  if (result.isTruncated) {
    lines.push(`(Only the first ${SEARCH_RESULT_LIMIT} matches; narrow the query to see more.)`);
  }
  return lines.join("\n");
}

export function createBackupSearchTool(deps: BackupToolDeps): Tool<BackupSearchInput, string> {
  return {
    name: BACKUP_SEARCH_TOOL,
    description:
      "Search the backup mirror for files in your helpers, projects and other backed-up work " +
      "directories, and see how each backed-up copy compares with the live file (same, " +
      "different, or missing). Use it to find a good copy after a bad edit or an accidental " +
      "delete, then restore it with backup_restore. The mirror holds one copy of each file, " +
      "from when it last ran. Read-only. Sycamore's own files (memory, config, the database) " +
      "are not searchable here.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            'Part of a file name or path, e.g. "socials" or "helpers/socials/". Wildcards: ' +
            "* within a name, ** across directories, ? one character.",
        },
      },
      required: ["query"],
    },
    category: "introspection",
    capability_tags: ["reads_filesystem"],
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

    async handler(input: BackupSearchInput): Promise<ToolResult<string>> {
      try {
        const result = searchMirror(deps.config, input.query, {
          sqlitePath: deps.mirrorDeps.database.sqlitePath,
        });
        return { success: true, content: formatSearchResult(result, input.query) };
      } catch (err) {
        return backupToolError(BACKUP_SEARCH_TOOL, err);
      }
    },
  };
}
