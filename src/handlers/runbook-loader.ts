/**
 * Handler runbook loader.
 *
 * Loads handler runbooks from the handlers directory on disk. Runbooks
 * are read fresh at dispatch time — no caching — so operator edits
 * take effect immediately without a restart.
 *
 * Resolution order for a given event type (e.g. "auth.ssh.failed_login"):
 *   1. Exact match: auth_ssh_failed_login.md
 *   2. Prefix matches (progressively shorter): auth_ssh.md, auth.md
 *   3. default.md
 *   4. No handler found (event is unhandled — not an error)
 */

import { readFile, access } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../lib/log.js";
import { parseYamlFrontmatter } from "../lib/yaml-frontmatter.js";
import type { HandlerFrontmatter, LoadedRunbook, RunbookResolution } from "./types.js";
import { hasErrnoCode } from "../lib/expected-errors.js";

// ── Helpers ──────────────────────────────────────────────────────

/**
 * Translate an event type to a filename stem by replacing dots
 * with underscores: "auth.ssh.failed_login" → "auth_ssh_failed_login"
 */
export function eventTypeToFilename(eventType: string): string {
  return eventType.replace(/\./g, "_");
}

/**
 * Generate candidate filenames for prefix matching.
 * "auth.ssh.failed_login" → ["auth_ssh_failed_login", "auth_ssh", "auth"]
 *
 * The first element is the exact match; the rest are progressively
 * shorter prefixes derived by splitting on dots first.
 */
export function candidateStems(eventType: string): string[] {
  const parts = eventType.split(".");
  const stems: string[] = [];

  // Full match (dots → underscores).
  stems.push(eventTypeToFilename(eventType));

  // Progressively shorter prefixes (drop rightmost segment each time).
  for (let i = parts.length - 1; i >= 1; i--) {
    stems.push(parts.slice(0, i).join("_"));
  }

  return stems;
}

/**
 * Check whether a file exists and is readable.
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      log.warn("runbook-loader: file exists but can't be read", { path, error });
    }
    return false;
  }
}

// ── Parsing ──────────────────────────────────────────────────────

/**
 * Parse a raw runbook file's content into a LoadedRunbook.
 * Validates that frontmatter fields are the expected types;
 * ignores unknown fields silently.
 */
export function parseRunbook(filePath: string, raw: string): LoadedRunbook {
  const parsed = parseYamlFrontmatter(raw);

  const frontmatter: HandlerFrontmatter = {};

  if (Array.isArray(parsed.data.event_types)) {
    frontmatter.event_types = parsed.data.event_types.filter(
      (v: unknown): v is string => typeof v === "string",
    );
  }

  if (Array.isArray(parsed.data.allowed_tools)) {
    frontmatter.allowed_tools = parsed.data.allowed_tools.filter(
      (v: unknown): v is string => typeof v === "string",
    );
  }

  if (typeof parsed.data.model_alias === "string") {
    frontmatter.model_alias = parsed.data.model_alias;
  }

  if (typeof parsed.data.severity_threshold === "string") {
    frontmatter.severity_threshold = parsed.data.severity_threshold;
  }

  if (typeof parsed.data.escalate_to === "string") {
    frontmatter.escalate_to = parsed.data.escalate_to;
  }

  return {
    path: filePath,
    frontmatter,
    body: parsed.content.trim(),
  };
}

// ── Resolution ───────────────────────────────────────────────────

/**
 * Resolve an event type to a handler runbook file.
 *
 * Tries exact match first, then progressively shorter prefix matches,
 * then default.md, then gives up. Returns the resolution kind so
 * the caller can log how the match was found.
 */
export async function resolveRunbook(
  handlersDir: string,
  eventType: string,
): Promise<RunbookResolution> {
  const stems = candidateStems(eventType);

  // Try exact match, then each prefix.
  for (let i = 0; i < stems.length; i++) {
    const filePath = join(handlersDir, `${stems[i]}.md`);
    if (await fileExists(filePath)) {
      const raw = await readFile(filePath, "utf-8");
      const kind = i === 0 ? "exact" : "prefix";
      log.debug("handler runbook resolved", { eventType, kind, path: filePath });
      return { kind, runbook: parseRunbook(filePath, raw) };
    }
  }

  // Try default.md.
  const defaultPath = join(handlersDir, "default.md");
  if (await fileExists(defaultPath)) {
    const raw = await readFile(defaultPath, "utf-8");
    log.debug("handler runbook resolved via default", { eventType, path: defaultPath });
    return { kind: "default", runbook: parseRunbook(defaultPath, raw) };
  }

  // No handler found — not an error.
  log.debug("no handler runbook found for event type", { eventType, handlersDir });
  return { kind: "none", runbook: null };
}

/**
 * Load a runbook by absolute path. Used for system crons that
 * specify their handler_path directly (no resolution needed).
 *
 * Returns null if the file doesn't exist.
 */
export async function loadRunbookByPath(filePath: string): Promise<LoadedRunbook | null> {
  if (!(await fileExists(filePath))) {
    log.warn("handler runbook not found at path", { path: filePath });
    return null;
  }

  const raw = await readFile(filePath, "utf-8");
  return parseRunbook(filePath, raw);
}
