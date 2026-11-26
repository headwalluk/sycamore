/**
 * `web_search` tool — search the web and return ranked results.
 *
 * The tool layer owns:
 *   - Input validation (non-empty query, max_results capping).
 *   - Default resolution (max results, timeout, locale from config/context).
 *   - Error normalization (backends return typed errors; we map to ToolResult).
 *   - Audit hook (`provider` recorded in side_effects).
 */

import { log } from "../../lib/log.js";
import { HARD_FALLBACK_LOCALE } from "../../locale/index.js";
import { CallThrottle, searchWithRateLimit } from "./rate-limit.js";
import { fetchedNow } from "../result-times.js";
import type { SideEffectRef, Tool, ToolContext, ToolResult } from "../types.js";
import type {
  NormalizedWebSearchRequest,
  WebSearchBackend,
  WebSearchError,
  WebSearchInput,
  WebSearchOutput,
} from "./types.js";
import { rethrowUnlessRangeError } from "../../lib/expected-errors.js";

// ── Config ───────────────────────────────────────────────────────

/** Resolved config the tool reads at every dispatch. */
export interface WebSearchToolConfig {
  /** Default number of results when the caller doesn't specify. */
  defaultMaxResults: number;
  /** Absolute cap on results per search. */
  hardMaxResults: number;
  /** Default request timeout in seconds. */
  timeoutSeconds: number;
  /**
   * Minimum interval in milliseconds between the starts of consecutive
   * searches. Smooths our outbound burst rate to stay under provider
   * rate limits. `0` disables the throttle (the default).
   */
  minIntervalMs: number;
  /**
   * Maximum number of retries after a backend returns `rate_limited`
   * (HTTP 429). `0` disables retrying.
   */
  rateLimitRetries: number;
  /**
   * Fallback backoff in milliseconds before a rate-limit retry, used
   * when the backend's 429 carried no `Retry-After` hint.
   */
  rateLimitBackoffMs: number;
  /**
   * Fallback locale used to derive region/language hints when the
   * dispatch doesn't supply one on `ToolContext.locale`. Resolved at
   * startup from `agent.locale` → host OS `LANG` → hard fallback.
   */
  defaultLocale: string;
}

/** Sensible defaults for a fresh install. */
export const WEB_SEARCH_DEFAULTS: WebSearchToolConfig = {
  defaultMaxResults: 10,
  hardMaxResults: 25,
  timeoutSeconds: 15,
  minIntervalMs: 0,
  rateLimitRetries: 1,
  rateLimitBackoffMs: 1000,
  defaultLocale: HARD_FALLBACK_LOCALE,
};

// ── Locale parsing ──────────────────────────────────────────────

/**
 * Extract language and region from a BCP-47 locale tag.
 * Uses `Intl.Locale` for robust parsing.
 */
function parseLocale(locale: string): { language?: string; region?: string } {
  try {
    const parsed = new Intl.Locale(locale);
    return {
      language: parsed.language,
      region: parsed.region,
    };
  } catch (error) {
    rethrowUnlessRangeError(error);
    return {};
  }
}

// ── Error mapping ────────────────────────────────────────────────

function emptyOutput(query: string): WebSearchOutput {
  return {
    query,
    results: [],
    provider: "",
    ...fetchedNow(),
  };
}

function failure(query: string, error: WebSearchError): ToolResult<WebSearchOutput> {
  return {
    success: false,
    content: emptyOutput(query),
    error: { code: error.code, message: error.message },
  };
}

// ── Tool factory ─────────────────────────────────────────────────

export function createWebSearchTool(
  backend: WebSearchBackend,
  config: WebSearchToolConfig = WEB_SEARCH_DEFAULTS,
): Tool<WebSearchInput, WebSearchOutput> {
  // One throttle per tool instance (created once at startup): its
  // last-call timestamp persists across every handler invocation.
  const throttle = new CallThrottle(config.minIntervalMs);

  return {
    name: "web_search",
    description:
      "Search the web and return ranked results with URLs, titles, and snippets. " +
      "Supports optional region and freshness filters. " +
      "Use this to discover pages, then web_fetch to read them.",

    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The search query.",
        },
        max_results: {
          type: "number",
          description: `Number of results to return (default ${config.defaultMaxResults}, max ${config.hardMaxResults}).`,
        },
        region: {
          type: "string",
          description:
            'Optional region hint for localised results (e.g. "uk", "us"). Backend-dependent.',
        },
        freshness: {
          type: "string",
          enum: ["day", "week", "month", "year"],
          description: "Optional freshness filter to limit results by recency.",
        },
      },
      required: ["query"],
    },

    category: "web",
    capability_tags: ["network_egress"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler"],
    timeout_seconds: Math.max(config.timeoutSeconds + 5, 15),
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

    async handler(
      input: WebSearchInput,
      context?: ToolContext,
    ): Promise<ToolResult<WebSearchOutput>> {
      // Validate query.
      const query = input.query?.trim();
      if (!query) {
        return failure(input.query ?? "", {
          code: "missing_query",
          message: "Search query must be a non-empty string.",
        });
      }

      // Resolve max results within hard cap.
      const maxResults = Math.min(
        Math.max(1, input.max_results ?? config.defaultMaxResults),
        config.hardMaxResults,
      );

      // Resolve locale → language + region.
      const locale = context?.locale ?? config.defaultLocale;
      const { language, region: localeRegion } = parseLocale(locale);

      // Per-call region override takes precedence over locale-derived region.
      const effectiveRegion = input.region ?? localeRegion;

      const request: NormalizedWebSearchRequest = {
        query,
        maxResults,
        timeoutMs: config.timeoutSeconds * 1000,
        region: effectiveRegion,
        freshness: input.freshness,
        language,
      };

      const outcome = await searchWithRateLimit(backend, request, throttle, {
        maxRetries: config.rateLimitRetries,
        backoffMs: config.rateLimitBackoffMs,
      });

      if (!outcome.ok) {
        return failure(query, outcome.error);
      }

      const output: WebSearchOutput = {
        query,
        results: outcome.result.results,
        provider: backend.name,
        ...fetchedNow(),
      };

      const sideEffects: SideEffectRef[] = [
        {
          kind: "web_search",
          detail: `${backend.name} ${output.results.length} results for "${query}"`,
        },
      ];

      log.debug("web_search ok", {
        backend: backend.name,
        query,
        results: output.results.length,
        region: effectiveRegion,
        freshness: input.freshness,
      });

      return {
        success: true,
        content: output,
        side_effects: sideEffects,
      };
    },
  };
}
