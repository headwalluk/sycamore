/**
 * Shared types for the `web_search` tool and its pluggable backends.
 *
 * The tool layer handles input validation, max-results capping, locale
 * resolution, and audit logging. Backends are thin adapters that take a
 * normalized request (already validated, defaults resolved) and return
 * ranked results — or a typed error.
 */

// ── Public tool shape ────────────────────────────────────────────

/** Input accepted by the `web_search` tool from the LLM. */
export interface WebSearchInput {
  /** The search query string. */
  query: string;
  /** Override the configured default max results (hard cap still applies). */
  max_results?: number;
  /**
   * Optional region hint (e.g. `"uk"`, `"us"`). Backend-dependent —
   * backends that don't support region filtering silently ignore it.
   */
  region?: string;
  /**
   * Optional freshness filter. Backends that don't support freshness
   * filtering silently ignore it.
   */
  freshness?: "day" | "week" | "month" | "year";
}

/** A single search result. */
export interface WebSearchResultItem {
  /** Full URL of the result page. */
  url: string;
  /** Page title as returned by the search backend. */
  title: string;
  /** Snippet / description text. */
  snippet: string;
  /** 1-based rank in the result set. */
  rank: number;
  /** ISO-8601 date string, when the backend provides publication date. */
  published_at?: string;
}

/** Successful output returned by the `web_search` tool. */
export interface WebSearchOutput {
  /** The query as submitted. */
  query: string;
  /** Ranked search results. */
  results: WebSearchResultItem[];
  /** Backend that served the request (e.g. `"brave"`, `"searxng"`). */
  provider: string;
  /** ISO-8601 timestamp of when the search completed. */
  fetched_at: string;
  /** The same time in the host's local time zone, e.g. "Thu 2026-10-15 09:58 BST". */
  fetched_local: string;
}

// ── Error shape ──────────────────────────────────────────────────

/**
 * Canonical error codes. Tool layer normalizes backend errors into
 * this set so the agent sees a stable taxonomy regardless of which
 * backend is active.
 */
export const WEB_SEARCH_ERROR_CODES = [
  "missing_query", // empty or whitespace-only query
  "backend_error", // non-retryable backend failure (5xx, parse error, etc.)
  "timeout", // request exceeded timeout
  "rate_limited", // 429 from the backend
  "auth_failed", // 401/403 — API key invalid or missing
  "invalid_config", // backend misconfigured (missing endpoint, etc.)
] as const;
export type WebSearchErrorCode = (typeof WEB_SEARCH_ERROR_CODES)[number];

export interface WebSearchError {
  code: WebSearchErrorCode;
  message: string;
  /** Backend that produced the error. */
  provider?: string;
  /**
   * For `rate_limited` errors: the server-advised retry delay in
   * milliseconds, parsed from the `Retry-After` response header when
   * present. The tool layer uses this to time its backoff before
   * retrying; absent when the backend gave no hint.
   */
  retryAfterMs?: number;
}

// ── Backend contract ─────────────────────────────────────────────

/**
 * What the tool layer hands to a backend after validation and
 * default resolution. Backends do not re-validate the query or
 * enforce caps — by the time they receive this request, the tool
 * layer has already approved and normalized it.
 */
export interface NormalizedWebSearchRequest {
  /** The search query, already validated as non-empty. */
  query: string;
  /** Resolved max results (within the hard cap). */
  maxResults: number;
  /** Resolved timeout in milliseconds. */
  timeoutMs: number;
  /**
   * Region hint derived from the resolved locale or per-call override.
   * Backends map this to their own parameter names (Brave: `country`,
   * SearXNG: part of `language`, etc.).
   */
  region?: string;
  /** Freshness filter, when the caller specified one. */
  freshness?: "day" | "week" | "month" | "year";
  /**
   * Language hint derived from the resolved locale. Backends map this
   * to their own parameter names (Brave: `search_lang`, SearXNG:
   * `language`, etc.).
   */
  language?: string;
}

/**
 * Discriminated-union outcome from a backend. Backends do not throw
 * for expected error conditions (network failures, HTTP errors, auth
 * failures) — they return `{ ok: false, error }` so the tool layer
 * can normalize and audit uniformly.
 */
export type WebSearchBackendOutcome =
  { ok: true; result: WebSearchBackendResult } | { ok: false; error: WebSearchError };

/**
 * What a backend returns on success. The tool layer attaches
 * `provider`, `fetched_at`, and the original `query` to produce
 * the final `WebSearchOutput`.
 */
export interface WebSearchBackendResult {
  results: WebSearchResultItem[];
}

/**
 * The pluggable backend interface. Each implementation is a thin
 * adapter — a searcher and an error-normalizer.
 */
export interface WebSearchBackend {
  /** Stable identifier, matches the TOML `backend` selector. */
  readonly name: string;
  /** Perform the search. Must honour `timeoutMs` and `maxResults`. */
  search(request: NormalizedWebSearchRequest): Promise<WebSearchBackendOutcome>;
}
