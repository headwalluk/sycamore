/**
 * directories tool — the resolved well-known directories for this node.
 *
 * Reports each well-known directory (the agent's home, its Sycamore state
 * directories, and the host user directories) with its resolved absolute
 * path, whether it exists on disk, and whether it's the default or an
 * operator override. Read-only: no writes, no shell — safety-trivial.
 *
 * Lets the agent (and the operator, through chat) verify how `[directories]`
 * config resolved — e.g. confirm where `projects` points after a config
 * change, or check that the memory/data dirs landed where expected.
 */

import { existsSync } from "node:fs";
import { log } from "../lib/log.js";
import { resolveDirectories, type SycamoreDirectories } from "../directories.js";
import type { Tool, ToolResult } from "./types.js";

export interface DirectoryEntry {
  /** Well-known directory key, e.g. "projects". */
  name: string;
  /** Resolved absolute path. */
  path: string;
  /** Whether the path currently exists on disk. */
  exists: boolean;
  /** False when the operator has overridden this path away from its default. */
  is_default: boolean;
}

export interface DirectoriesOutput {
  directories: DirectoryEntry[];
}

/**
 * Reported in a readable order: identity first, then Sycamore state
 * directories, then the host user directories.
 */
const REPORTED_KEYS: readonly (keyof SycamoreDirectories)[] = [
  "home",
  "sycamore",
  "memory",
  "data",
  "handlers",
  "addressBook",
  "helpers",
  "docs",
  "projects",
  "documents",
  "downloads",
  "pictures",
  "music",
  "videos",
];

/**
 * Build the `directories` tool, closing over the directories the daemon
 * actually resolved at boot — so what the tool reports is exactly what every
 * other subsystem uses (including a `projects` path bridged from the
 * deprecated `[tasks].workspace_root` alias).
 */
export function createDirectoriesTool(
  directories: SycamoreDirectories,
): Tool<Record<string, never>, DirectoriesOutput> {
  // Defaults resolved against the same home, so `is_default` flags any path
  // the operator has moved — a non-default `projects` (whether set directly or
  // bridged from the legacy alias) reads as an override, which is correct.
  const defaults = resolveDirectories({}, directories.home);

  return {
    name: "directories",
    description:
      "Return the resolved well-known directories for this node: the agent's home, its " +
      "Sycamore state directories (memory, data, address book, helpers, docs), and the host " +
      "user directories (projects, documents, downloads, pictures, music, videos). Each entry " +
      "carries its absolute path, whether it exists on disk, and whether it's the default or an " +
      "operator override. No input required. Useful for verifying how the [directories] config " +
      "resolved — for example, confirming where 'projects' points.",

    input_schema: {
      type: "object",
      properties: {},
      required: [],
    },

    category: "system",
    capability_tags: [],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler", "always"],
    timeout_seconds: 5,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: true,

    toCanonicalSchema() {
      return {
        name: this.name,
        description: this.description,
        input_schema: this.input_schema,
      };
    },

    async handler(): Promise<ToolResult<DirectoriesOutput>> {
      const entries: DirectoryEntry[] = REPORTED_KEYS.map((key) => {
        const path = directories[key];
        return {
          name: key,
          path,
          exists: existsSync(path),
          is_default: path === defaults[key],
        };
      });

      log.debug("directories", { count: entries.length });
      return { success: true, content: { directories: entries } };
    },
  };
}
