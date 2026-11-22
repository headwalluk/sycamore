/**
 * Config parsing + bootstrap helpers for the `web_search` tool.
 *
 * `parseWebSearchConfig` turns the TOML section into resolved runtime
 * config (plus the backend name). `buildWebSearchTool` is the one-call
 * bootstrap that wires a backend registry, config, and API keys
 * together and returns a ready-to-register tool.
 *
 * Unlike `web_fetch`, there is no zero-config default backend — every
 * `web_search` backend requires either an API key or a configured
 * endpoint. The operator must explicitly set `backend = "..."`.
 */

import type { Tool } from "../types.js";
import { createBraveBackend, DEFAULT_BRAVE_ENDPOINT } from "./backends/brave.js";
import { createSearXNGBackend } from "./backends/searxng.js";
import { WebSearchRegistry } from "./registry.js";
import { createWebSearchTool, WEB_SEARCH_DEFAULTS, type WebSearchToolConfig } from "./tool.js";
import type { WebSearchInput, WebSearchOutput } from "./types.js";

// ── TOML shape ───────────────────────────────────────────────────

/** Raw `[tools.web_search]` section as it appears in `sycamore.toml`. */
export interface TomlWebSearchConfig {
  backend?: string;
  default_max_results?: number;
  hard_max_results?: number;
  timeout_seconds?: number;
  /** Minimum ms between consecutive searches (0 = no throttle). */
  min_interval_ms?: number;
  /** Retries after a 429 from the backend (0 = no retry). */
  rate_limit_retries?: number;
  /** Fallback backoff ms before a retry when no `Retry-After` is given. */
  rate_limit_backoff_ms?: number;
  /** Per-backend subsections, accessed by backend name. */
  brave?: {
    endpoint?: string;
    /**
     * Brave API key. Replaces the legacy `BRAVE_SEARCH_API_KEY` env
     * var (still honoured as a fallback during the chunk-2
     * transition).
     */
    api_key?: string;
  };
  searxng?: {
    endpoint?: string;
  };
}

// ── Parsing ──────────────────────────────────────────────────────

export interface ParsedWebSearchConfig {
  backend: string;
  tool: Omit<WebSearchToolConfig, "defaultLocale">;
  brave: { endpoint: string; apiKey?: string };
  searxng: { endpoint?: string };
}

/**
 * Parse a raw TOML `[tools.web_search]` section into a resolved runtime
 * config. Missing values fall back to `WEB_SEARCH_DEFAULTS`. Typed fields
 * with the wrong JS type throw at startup — misconfiguration is a
 * startup failure, per CLAUDE.md.
 *
 * Unlike web_fetch, there is no sensible default backend. The operator
 * must set `backend` explicitly.
 */
export function parseWebSearchConfig(raw: unknown): ParsedWebSearchConfig {
  if (raw !== undefined && (typeof raw !== "object" || raw === null)) {
    throw new Error(`[tools.web_search] must be a table, got ${typeof raw}`);
  }
  const section = (raw ?? {}) as Record<string, unknown>;

  const backend = requireString(section, "backend", "");
  if (!backend) {
    throw new Error(
      `[tools.web_search] requires an explicit "backend" setting. ` +
        `Available backends: brave, searxng.`,
    );
  }

  const defaultMaxResults = requireInteger(
    section,
    "default_max_results",
    WEB_SEARCH_DEFAULTS.defaultMaxResults,
  );
  const hardMaxResults = requireInteger(
    section,
    "hard_max_results",
    WEB_SEARCH_DEFAULTS.hardMaxResults,
  );
  const timeoutSeconds = requireNumber(
    section,
    "timeout_seconds",
    WEB_SEARCH_DEFAULTS.timeoutSeconds,
  );
  const minIntervalMs = requireInteger(
    section,
    "min_interval_ms",
    WEB_SEARCH_DEFAULTS.minIntervalMs,
  );
  const rateLimitRetries = requireInteger(
    section,
    "rate_limit_retries",
    WEB_SEARCH_DEFAULTS.rateLimitRetries,
  );
  const rateLimitBackoffMs = requireInteger(
    section,
    "rate_limit_backoff_ms",
    WEB_SEARCH_DEFAULTS.rateLimitBackoffMs,
  );

  // Sanity checks.
  if (defaultMaxResults < 1) {
    throw new Error(
      `[tools.web_search] default_max_results must be >= 1, got ${defaultMaxResults}`,
    );
  }
  if (hardMaxResults < 1) {
    throw new Error(`[tools.web_search] hard_max_results must be >= 1, got ${hardMaxResults}`);
  }
  if (defaultMaxResults > hardMaxResults) {
    throw new Error(
      `[tools.web_search] default_max_results (${defaultMaxResults}) exceeds hard_max_results (${hardMaxResults})`,
    );
  }
  if (timeoutSeconds < 1) {
    throw new Error(`[tools.web_search] timeout_seconds must be >= 1, got ${timeoutSeconds}`);
  }
  if (minIntervalMs < 0) {
    throw new Error(`[tools.web_search] min_interval_ms must be >= 0, got ${minIntervalMs}`);
  }
  if (rateLimitRetries < 0) {
    throw new Error(`[tools.web_search] rate_limit_retries must be >= 0, got ${rateLimitRetries}`);
  }
  if (rateLimitBackoffMs < 0) {
    throw new Error(
      `[tools.web_search] rate_limit_backoff_ms must be >= 0, got ${rateLimitBackoffMs}`,
    );
  }

  // Per-backend subsections.
  const braveSection = (section.brave ?? {}) as Record<string, unknown>;
  const searxngSection = (section.searxng ?? {}) as Record<string, unknown>;

  const braveEndpoint = requireString(braveSection, "endpoint", DEFAULT_BRAVE_ENDPOINT);
  let braveApiKey: string | undefined;
  if (braveSection.api_key !== undefined) {
    if (typeof braveSection.api_key !== "string") {
      throw new Error(
        `[tools.web_search.brave] api_key must be a string, got ${typeof braveSection.api_key}`,
      );
    }
    braveApiKey = braveSection.api_key;
  }
  const searxngEndpoint =
    typeof searxngSection.endpoint === "string" ? searxngSection.endpoint : undefined;

  return {
    backend,
    tool: {
      defaultMaxResults,
      hardMaxResults,
      timeoutSeconds,
      minIntervalMs,
      rateLimitRetries,
      rateLimitBackoffMs,
    },
    brave: { endpoint: braveEndpoint, apiKey: braveApiKey },
    searxng: { endpoint: searxngEndpoint },
  };
}

function requireString(obj: Record<string, unknown>, key: string, fallback: string): string {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string") {
    throw new Error(
      `[tools.web_search] "${key}" must be a string, got ${typeof value} (${JSON.stringify(value)})`,
    );
  }
  return value;
}

/** A whole-number setting (a count, bytes, milliseconds): `requireNumber`, and an integer. */
function requireInteger(obj: Record<string, unknown>, key: string, fallback: number): number {
  const value = requireNumber(obj, key, fallback);
  if (!Number.isInteger(value)) {
    throw new Error(`[tools.web_search] "${key}" must be a whole number, got ${value}`);
  }
  return value;
}

function requireNumber(obj: Record<string, unknown>, key: string, fallback: number): number {
  const value = obj[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `[tools.web_search] "${key}" must be a finite number, got ${typeof value} (${JSON.stringify(value)})`,
    );
  }
  return value;
}

// ── API keys ────────────────────────────────────────────────────

/**
 * Optional override for backend-specific API keys. Reserved for
 * tests that want to inject keys without parking them in TOML; live
 * Sycamore reads keys from the parsed TOML directly.
 */
export interface WebSearchApiKeys {
  braveSearchApiKey?: string;
}

// ── Bootstrap ────────────────────────────────────────────────────

/**
 * One-call bootstrap used at app startup: register the shipped backends,
 * pick the one the operator configured, and return a ready-to-register
 * tool. Fails loudly when the configured backend is unknown or when a
 * required API key is missing.
 */
export function buildWebSearchTool(
  rawSection: unknown,
  defaultLocale: string,
  apiKeys: WebSearchApiKeys,
): Tool<WebSearchInput, WebSearchOutput> {
  const parsed = parseWebSearchConfig(rawSection);

  // The api_key flows from `[tools.web_search.brave].api_key` in
  // sycamore.toml. The `apiKeys` argument is a test-only override
  // — production callers pass `{}` and rely on the TOML value.
  const braveApiKey = parsed.brave.apiKey ?? apiKeys.braveSearchApiKey;

  const registry = new WebSearchRegistry();

  // Brave: requires an API key.
  if (braveApiKey) {
    registry.register(
      createBraveBackend({
        endpoint: parsed.brave.endpoint,
        apiKey: braveApiKey,
      }),
    );
  }

  // SearXNG: requires an endpoint.
  if (parsed.searxng.endpoint) {
    registry.register(
      createSearXNGBackend({
        endpoint: parsed.searxng.endpoint,
      }),
    );
  }

  // If the selected backend wasn't registered (missing key / missing
  // endpoint), `select` will throw with a clear error.
  if (parsed.backend === "brave" && !braveApiKey) {
    throw new Error(
      `[tools.web_search] backend "brave" requires an API key. ` +
        `Set [tools.web_search.brave] api_key in sycamore.toml, ` +
        `or choose a different backend.`,
    );
  }
  if (parsed.backend === "searxng" && !parsed.searxng.endpoint) {
    throw new Error(
      `[tools.web_search] backend "searxng" requires [web_search.searxng] endpoint in sycamore.toml. ` +
        `Set the endpoint URL or choose a different backend.`,
    );
  }

  const backend = registry.select(parsed.backend);
  return createWebSearchTool(backend, { ...parsed.tool, defaultLocale });
}
