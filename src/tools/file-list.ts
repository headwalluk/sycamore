/**
 * file_list tool — list directory contents with metadata.
 *
 * Returns name, type (file/directory/symlink/other), size, and mtime
 * for each entry. Sorted by name by default. Non-recursive — lists
 * only the immediate contents of the target directory.
 *
 * Paths are resolved the same way as file_read: relative from home,
 * tilde expansion, or absolute.
 *
 * Security boundary is the OS (filesystem permissions).
 */

import { readdir, stat, lstat } from "node:fs/promises";
import { join } from "node:path";
import { formatLocalTime, formatRelativeTime } from "../lib/local-time.js";
import { log } from "../lib/log.js";
import { resolveToolPath } from "./path-resolve.js";
import { asOf } from "./result-times.js";
import type { Tool, ToolResult } from "./types.js";

// ── Constants ────────────────────────────────────────────────────

/** Maximum entries to return to avoid overwhelming LLM context. */
const DEFAULT_MAX_ENTRIES = 200;

// ── Types ────────────────────────────────────────────────────────

export interface FileListInput {
  /** Path to the directory. Absolute, relative from home, or ~/prefixed. */
  path: string;
  /** Include hidden files (names starting with .). Default false. */
  show_hidden?: boolean;
  /** Maximum entries to return. Default 200. */
  max_entries?: number;
}

export interface FileListEntry {
  name: string;
  type: "file" | "directory" | "symlink" | "other";
  size_bytes: number;
  /** UTC; empty when the entry couldn't be read. */
  modified_at: string;
  modified_local: string | null;
  modified_relative: string | null;
}

export interface FileListOutput {
  path: string;
  entries: FileListEntry[];
  total_count: number;
  truncated: boolean;
  /** Local time of this call: what `*_relative` is relative to. */
  as_of: string;
}

// ── Helpers ──────────────────────────────────────────────────────

function entryType(stats: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): FileListEntry["type"] {
  if (stats.isSymbolicLink()) return "symlink";
  if (stats.isDirectory()) return "directory";
  if (stats.isFile()) return "file";
  return "other";
}

// ── Tool ─────────────────────────────────────────────────────────

export const fileListTool: Tool<FileListInput, FileListOutput> = {
  name: "file_list",
  description:
    "List the contents of a directory with metadata (type, size, modification time). " +
    "Paths can be absolute, relative to the home directory, or use ~/. " +
    "Non-recursive — lists immediate contents only.",

  input_schema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Path to the directory. Absolute (/etc), relative from home (Documents), or tilde-prefixed (~/projects).",
      },
      show_hidden: {
        type: "boolean",
        description: "Include hidden files (starting with .). Default false.",
      },
      max_entries: {
        type: "number",
        description: `Maximum entries to return. Default ${DEFAULT_MAX_ENTRIES}.`,
      },
    },
    required: ["path"],
  },

  category: "system",
  capability_tags: ["reads_filesystem"],
  required_scopes: ["chat"],
  available_in: ["conversation", "task_iteration", "handler"],
  timeout_seconds: 10,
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

  async handler(input: FileListInput): Promise<ToolResult<FileListOutput>> {
    const resolvedPath = resolveToolPath(input.path);
    const showHidden = input.show_hidden ?? false;
    const maxEntries = input.max_entries ?? DEFAULT_MAX_ENTRIES;

    // Check the path exists and is a directory.
    let dirStats;
    try {
      dirStats = await stat(resolvedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return {
          success: false,
          content: { path: resolvedPath, entries: [], total_count: 0, truncated: false, as_of: "" },
          error: { code: "NOT_FOUND", message: `Directory not found: ${resolvedPath}` },
        };
      }
      if (code === "EACCES") {
        return {
          success: false,
          content: { path: resolvedPath, entries: [], total_count: 0, truncated: false, as_of: "" },
          error: { code: "PERMISSION_DENIED", message: `Permission denied: ${resolvedPath}` },
        };
      }
      return {
        success: false,
        content: { path: resolvedPath, entries: [], total_count: 0, truncated: false, as_of: "" },
        error: { code: "LIST_ERROR", message: `Cannot stat path: ${(err as Error).message}` },
      };
    }

    if (!dirStats.isDirectory()) {
      return {
        success: false,
        content: { path: resolvedPath, entries: [], total_count: 0, truncated: false, as_of: "" },
        error: { code: "NOT_A_DIRECTORY", message: `Not a directory: ${resolvedPath}` },
      };
    }

    // Read directory entries.
    let names: string[];
    try {
      names = await readdir(resolvedPath);
    } catch (err) {
      return {
        success: false,
        content: { path: resolvedPath, entries: [], total_count: 0, truncated: false, as_of: "" },
        error: { code: "LIST_ERROR", message: `Cannot read directory: ${(err as Error).message}` },
      };
    }

    // Filter hidden files.
    if (!showHidden) {
      names = names.filter((n) => !n.startsWith("."));
    }

    // Sort alphabetically (directories and files mixed, like ls).
    names.sort((a, b) => a.localeCompare(b));

    const totalCount = names.length;
    const truncated = totalCount > maxEntries;
    const selected = truncated ? names.slice(0, maxEntries) : names;

    // Stat each entry.
    const now = new Date();
    const entries: FileListEntry[] = [];
    for (const name of selected) {
      const entryPath = join(resolvedPath, name);
      try {
        // Use lstat to detect symlinks (stat follows them).
        const entryStats = await lstat(entryPath);
        const modifiedAt = entryStats.mtime.toISOString();
        entries.push({
          name,
          type: entryType(entryStats),
          size_bytes: entryStats.size,
          modified_at: modifiedAt,
          modified_local: formatLocalTime(modifiedAt),
          modified_relative: formatRelativeTime(modifiedAt, now),
        });
      } catch (error) {
        // If we can't stat an individual entry, include it with minimal info.
        log.debug("file_list: can't stat entry, listing it without details", {
          path: entryPath,
          error,
        });
        entries.push({
          name,
          type: "other",
          size_bytes: 0,
          modified_at: "",
          modified_local: null,
          modified_relative: null,
        });
      }
    }

    log.debug("file_list", {
      path: resolvedPath,
      entries: entries.length,
      total: totalCount,
      truncated,
    });

    return {
      success: true,
      content: {
        path: resolvedPath,
        entries,
        total_count: totalCount,
        truncated,
        as_of: asOf(now),
      },
    };
  },
};
