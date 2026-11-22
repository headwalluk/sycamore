/**
 * Config parsing + bootstrap helpers for the `web_fetch` tool.
 *
 * `parseWebFetchConfig` turns the TOML section into resolved runtime
 * config (plus the backend name the operator chose). `buildWebFetchTool`
 * is the one-call bootstrap that wires a backend registry, config, and
 * robots cache together and returns a ready-to-register tool.
 */

import type { Tool } from "../types.js";
import { nativeReadabilityBackend } from "./backends/native-readability.js";
import { WebFetchRegistry } from "./registry.js";
import { RobotsCache } from "./robots.js";
import { createWebFetchTool, WEB_FETCH_DEFAULTS, type WebFetchToolConfig } from "./tool.js";
import type { WebFetchInput, WebFetchOutput } from "./types.js";

// ── TOML shape ───────────────────────────────────────────────────

/** Raw `[tools.web_fetch]` section as it appears in `sycamore.toml`. */
export interface TomlWebFetchConfig {
  backend?: string;
  max_response_bytes?: number;
  max_redirects?: number;
  timeout_seconds?: number;
  user_agent?: string;
  respect_robots_txt?: boolean;
  allow_internal?: boolean;
}

/** Default backend when the operator doesn't pick one. */
export const DEFAULT_WEB_FETCH_BACKEND = "native-readability";

// ── Parsing ──────────────────────────────────────────────────────

export interface ParsedWebFetchConfig {
  backend: string;
  tool: Omit<WebFetchToolConfig, "defaultLocale">;
}

/**
 * Parse a raw TOML `[tools.web_fetch]` section into a resolved runtime
 * config. Missing values fall back to `WEB_FETCH_DEFAULTS`. Typed fields
 * with the wrong JS type throw at startup — misconfiguration is a
 * startup failure, per CLAUDE.md.
 *
 * Locale is deliberately *not* a `[tools.web_fetch]` field — it is
 * resolved at dispatch time from the task → conversation → global →
 * host OS chain. The bootstrap injects the fallback rung separately.
 */
export function parseWebFetchConfig(raw: unknown): ParsedWebFetchConfig {
  if (raw !== undefined && (typeof raw !== "object" || raw === null)) {
    throw new Error(`[tools.web_fetch] must be a table, got ${typeof raw}`);
  }
  const section = (raw ?? {}) as Record<string, unknown>;

  const backend = requireString(section, "backend", DEFAULT_WEB_FETCH_BACKEND);
  const maxResponseBytes = requireInteger(
    section,
    "max_response_bytes",
    WEB_FETCH_DEFAULTS.maxResponseBytes,
  );
  const maxRedirects = requireInteger(section, "max_redirects", WEB_FETCH_DEFAULTS.maxRedirects);
  const timeoutSeconds = requireNumber(
    section,
    "timeout_seconds",
    WEB_FETCH_DEFAULTS.timeoutSeconds,
  );
  const userAgent = requireString(section, "user_agent", WEB_FETCH_DEFAULTS.userAgent);
  const respectRobotsTxt = requireBoolean(
    section,
    "respect_robots_txt",
    WEB_FETCH_DEFAULTS.respectRobotsTxt,
  );
  const allowInternal = requireBoolean(section, "allow_internal", WEB_FETCH_DEFAULTS.allowInternal);

  // Sanity checks that only matter for operator-supplied values. We
  // trust WEB_FETCH_DEFAULTS — they're compiled-in.
  if (maxResponseBytes < 1) {
    throw new Error(`[tools.web_fetch] max_response_bytes must be >= 1, got ${maxResponseBytes}`);
  }
  if (maxRedirects < 0) {
    throw new Error(`[tools.web_fetch] max_redirects must be >= 0, got ${maxRedirects}`);
  }
  if (timeoutSeconds < 1) {
    throw new Error(`[tools.web_fetch] timeout_seconds must be >= 1, got ${timeoutSeconds}`);
  }

  return {
    backend,
    tool: {
      maxResponseBytes,
      maxRedirects,
      timeoutSeconds,
      userAgent,
      respectRobotsTxt,
      allowInternal,
    },
  };
}

function requireString(obj: Record<string, unknown>, key: string, fallback: string): string {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    throw new Error(
      `[tools.web_fetch] "${key}" must be a string, got ${typeof value} (${JSON.stringify(value)})`,
    );
  }
  return value;
}

/** A whole-number setting (a count, bytes, milliseconds): `requireNumber`, and an integer. */
function requireInteger(obj: Record<string, unknown>, key: string, fallback: number): number {
  const value = requireNumber(obj, key, fallback);
  if (!Number.isInteger(value)) {
    throw new Error(`[tools.web_fetch] "${key}" must be a whole number, got ${value}`);
  }
  return value;
}

function requireNumber(obj: Record<string, unknown>, key: string, fallback: number): number {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `[tools.web_fetch] "${key}" must be a finite number, got ${typeof value} (${JSON.stringify(value)})`,
    );
  }
  return value;
}

function requireBoolean(obj: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new Error(
      `[tools.web_fetch] "${key}" must be a boolean, got ${typeof value} (${JSON.stringify(value)})`,
    );
  }
  return value;
}

// ── Bootstrap ────────────────────────────────────────────────────

/**
 * One-call bootstrap used at app startup: register the shipped backends,
 * pick the one the operator configured, and return a ready-to-register
 * tool. Fails loudly when the configured backend is unknown.
 */
export function buildWebFetchTool(
  rawSection: unknown,
  defaultLocale: string,
): Tool<WebFetchInput, WebFetchOutput> {
  const parsed = parseWebFetchConfig(rawSection);

  const registry = new WebFetchRegistry();
  registry.register(nativeReadabilityBackend);
  // Future backends (jina, etc.) will register here in Phase B.

  const backend = registry.select(parsed.backend);
  const robotsCache = new RobotsCache();
  return createWebFetchTool(backend, { ...parsed.tool, defaultLocale }, { robotsCache });
}
