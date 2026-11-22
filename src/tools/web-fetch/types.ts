/**
 * Shared types for the `web_fetch` tool and its pluggable backends.
 *
 * The tool layer handles URL validation, RFC1918/loopback guards,
 * robots.txt, size caps, timeouts, and audit logging. Backends are
 * thin adapters that take a normalized request (already validated,
 * defaults resolved) and return content — or a typed error.
 */

// ── Public tool shape ────────────────────────────────────────────

/** Input accepted by the `web_fetch` tool from the LLM. */
export interface WebFetchInput {
  /** Target URL. Must be http:// or https:// unless the backend explicitly supports more. */
  url: string;
  /** Override the configured max response size (bytes). */
  max_bytes?: number;
  /** Override the configured request timeout (seconds). */
  timeout_seconds?: number;
  /**
   * Per-call override of the robots.txt check. Defaults to the config value.
   * Setting this to `false` is loudly audited — don't do it casually.
   */
  respect_robots_txt?: boolean;
  /**
   * Per-call opt-in for fetches against RFC1918 / loopback / link-local
   * addresses. Requires `web_fetch.allow_internal = true` at the config
   * layer; this flag is otherwise ignored.
   */
  allow_internal?: boolean;
}

/** Successful output returned by the `web_fetch` tool. */
export interface WebFetchOutput {
  /** URL as originally requested. */
  url: string;
  /** URL after following redirects (may equal `url`). */
  final_url: string;
  /** HTTP status of the final response. */
  status: number;
  /** Content-Type header of the final response, normalized. */
  content_type: string;
  /** Extracted document title, when available. */
  title?: string;
  /**
   * Rendered content. Usually markdown. For unsupported binary types,
   * a short human-readable descriptor (e.g. `"image/png, 240 KB"`)
   * rather than base64 bytes.
   */
  content: string;
  /** ISO-8601 timestamp of when the fetch completed. */
  fetched_at: string;
  /** The same time in the host's local time zone, e.g. "Thu 2026-10-15 09:58 BST". */
  fetched_local: string;
  /** Whether the response was truncated against the size cap. */
  truncated: boolean;
  /** Total bytes received from the origin before any truncation. */
  bytes_fetched: number;
  /** Backend that served the request (e.g. `"native-readability"`). */
  provider: string;
}

// ── Error shape ──────────────────────────────────────────────────

/**
 * Canonical error codes. Tool layer normalizes backend errors into
 * this set so the agent sees a stable taxonomy regardless of which
 * backend is active.
 */
export const WEB_FETCH_ERROR_CODES = [
  "invalid_url", // malformed or missing URL
  "scheme_not_allowed", // e.g. file://, data:, javascript:
  "internal_address_blocked", // RFC1918/loopback without opt-in
  "robots_blocked", // robots.txt disallows this path
  "timeout", // request exceeded timeout_seconds
  "network_error", // DNS failure, connection refused, TLS error
  "http_error", // non-2xx final response
  "size_exceeded", // response too large to serve even truncated (rare)
  "parse_failed", // content received but could not be rendered
  "backend_error", // hosted backend returned a non-retryable error
] as const;
export type WebFetchErrorCode = (typeof WEB_FETCH_ERROR_CODES)[number];

export interface WebFetchError {
  code: WebFetchErrorCode;
  message: string;
  /** HTTP status code, when relevant (populated for `http_error`). */
  status?: number;
  /** Backend that produced the error. */
  provider?: string;
}

// ── Backend contract ─────────────────────────────────────────────

/**
 * What the tool layer hands to a backend after validation and
 * default resolution. Backends do not re-validate URLs, do not
 * check robots.txt, and do not worry about RFC1918 guards — by
 * the time they receive this request, the tool layer has already
 * approved it.
 */
export interface NormalizedWebFetchRequest {
  /** Fully-validated URL (http:// or https://). */
  url: string;
  /** Resolved size cap in bytes. */
  maxBytes: number;
  /** Resolved timeout in milliseconds. */
  timeoutMs: number;
  /** User-Agent header to send. */
  userAgent: string;
  /** Redirect cap. Backends that can't enforce this should document so. */
  maxRedirects: number;
  /**
   * Value for the `Accept-Language` header. Derived from the resolved
   * locale at tool-layer dispatch time (see `src/locale/`). A plain
   * BCP-47 tag like `"en-GB"` — backends emit it verbatim; they do not
   * add quality weights or language lists.
   */
  acceptLanguage: string;
  /**
   * May this request, and every redirect it follows, reach an internal
   * address? True only when the operator allows it and the call asked.
   * A backend that connects to the target itself must enforce this at
   * connect time, on every hop.
   */
  allowInternal: boolean;
}

/**
 * Discriminated-union outcome from a backend. Backends do not throw
 * for expected error conditions (network failures, HTTP errors, parse
 * failures) — they return `{ ok: false, error }` so the tool layer
 * can normalize and audit uniformly. Unexpected exceptions (bugs)
 * still propagate and are caught at the dispatcher level, same as
 * any other tool.
 */
export type WebFetchBackendOutcome =
  { ok: true; result: WebFetchBackendResult } | { ok: false; error: WebFetchError };

/**
 * What a backend returns on success. The tool layer attaches
 * `provider`, `fetched_at`, and the original requested `url` to
 * produce the final `WebFetchOutput`.
 */
export interface WebFetchBackendResult {
  final_url: string;
  status: number;
  content_type: string;
  title?: string;
  content: string;
  bytes_fetched: number;
  truncated: boolean;
}

/**
 * The pluggable backend interface. Each implementation is a thin
 * adapter — a fetcher, a parser, and an error-normalizer.
 */
export interface WebFetchBackend {
  /** Stable identifier, matches the TOML `backend` selector. */
  readonly name: string;
  /** Perform the fetch. Must honour `timeoutMs` and `maxBytes`. */
  fetch(request: NormalizedWebFetchRequest): Promise<WebFetchBackendOutcome>;
}
