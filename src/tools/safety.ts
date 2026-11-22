/**
 * Per-tool safety fragment resolution.
 *
 * Each tool can carry a `safety.md` next to its code (the in-tree default)
 * plus an optional operator override at `~/.sycamore/safety/tools/<name>.md`.
 * The override is appended to the default under an "Operator additions"
 * heading — additive, never replacement, so operators can sharpen or extend
 * rules without silently dropping shipped defaults.
 *
 * The resulting fragment is suffixed to the tool's description by the
 * registry when producing the canonical tool schema, so the rules ride
 * with the tool into every request the tool is enabled for.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "../lib/log.js";

/**
 * Resolves a concatenated safety fragment for a given tool name, or
 * `null` if neither the in-tree default nor an operator override is
 * present. Pure function modulo filesystem reads.
 */
export type ToolSafetyResolver = (toolName: string) => string | null;

export interface ToolSafetyPaths {
  /**
   * Root under which in-tree tool defaults live, one subdirectory per
   * tool (kebab-case). In dev this resolves to `src/tools`; in a built
   * distribution it resolves to the equivalent directory under `dist/`.
   */
  defaultsRoot: string;
  /**
   * Directory containing operator overrides, one flat file per tool
   * (snake_case, matching the tool's registered name). Typically
   * `~/.sycamore/safety/tools/`.
   */
  overridesRoot: string;
}

/** Read a file, returning its content or null if it doesn't exist. */
function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Convert a snake_case tool name into the kebab-case folder name used
 * in the source tree (e.g. `shell_exec` → `shell-exec`).
 */
function toolFolderName(toolName: string): string {
  return toolName.replace(/_/g, "-");
}

/**
 * Build a resolver closed over the given paths. The registry calls the
 * returned function once per enabled tool when assembling the canonical
 * tool schema.
 */
export function buildToolSafetyResolver(paths: ToolSafetyPaths): ToolSafetyResolver {
  return (toolName: string): string | null => {
    const folder = toolFolderName(toolName);
    const defaultPath = join(paths.defaultsRoot, folder, "safety.md");
    const overridePath = join(paths.overridesRoot, `${toolName}.md`);

    const defaultContent = readFileOrNull(defaultPath);
    const overrideContent = readFileOrNull(overridePath);

    if (defaultContent === null && overrideContent === null) {
      return null;
    }

    const defaultTrimmed = defaultContent?.trim() ?? "";
    const overrideTrimmed = overrideContent?.trim() ?? "";

    if (defaultTrimmed.length === 0 && overrideTrimmed.length === 0) {
      return null;
    }

    if (defaultTrimmed.length > 0 && overrideTrimmed.length > 0) {
      log.debug("tool safety fragment: default + operator override", { tool: toolName });
      return `${defaultTrimmed}\n\n---\n\n## Operator additions\n\n${overrideTrimmed}`;
    }

    if (defaultTrimmed.length > 0) {
      log.debug("tool safety fragment: default only", { tool: toolName });
      return defaultTrimmed;
    }

    log.debug("tool safety fragment: operator override only", { tool: toolName });
    return overrideTrimmed;
  };
}

/**
 * Append a safety fragment to a tool's description, separated by a
 * horizontal rule so the model sees them as distinct sections.
 */
export function attachSafetyFragment(description: string, fragment: string | null): string {
  if (!fragment) return description;
  return `${description}\n\n---\n\n${fragment}`;
}
