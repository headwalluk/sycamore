/**
 * Brave Search API backend for `web_search`.
 *
 * Uses the Brave Web Search API v1. Requires a `BRAVE_SEARCH_API_KEY`
 * env var (bearer token). The key is passed at construction time so
 * the startup gate catches missing keys before the first search.
 *
 * API docs: https://api.search.brave.com/app#/web/get/res%2Fv1%2Fweb%2Fsearch
 */

import { log } from "../../../lib/log.js";
import { parseRetryAfterMs } from "../rate-limit.js";
import type {
  NormalizedWebSearchRequest,
  WebSearchBackend,
  WebSearchBackendOutcome,
  WebSearchResultItem,
} from "../types.js";

// ── Brave API response shapes (subset we use) ───────────────────

interface BraveWebResult {
  url?: string;
  title?: string;
  description?: string;
  page_age?: string; // ISO-8601 date
}

interface BraveSearchResponse {
  web?: {
    results?: BraveWebResult[];
  };
}

// ── Locale mapping ──────────────────────────────────────────────

/**
 * Map a BCP-47 region subtag (e.g. `"GB"`, `"US"`) to Brave's
 * `country` parameter. Brave accepts ISO 3166-1 alpha-2 codes,
 * which is what BCP-47 region subtags already are.
 */
function mapRegion(region: string | undefined): string | undefined {
  if (!region) return undefined;
  // BCP-47 region subtags are already ISO 3166-1 alpha-2 (uppercase).
  return region.toUpperCase();
}

/**
 * Map a BCP-47 language subtag (e.g. `"en"`) to Brave's `search_lang`
 * parameter. Brave accepts ISO 639-1 two-letter codes.
 */
function mapLanguage(language: string | undefined): string | undefined {
  if (!language) return undefined;
  return language.toLowerCase();
}

/**
 * Map the freshness filter to Brave's date-range parameter.
 * Brave uses `pd` (past day), `pw` (past week), `pm` (past month),
 * `py` (past year).
 */
function mapFreshness(
  freshness: "day" | "week" | "month" | "year" | undefined,
): string | undefined {
  if (!freshness) return undefined;
  const map: Record<string, string> = {
    day: "pd",
    week: "pw",
    month: "pm",
    year: "py",
  };
  return map[freshness];
}

// ── Backend config ──────────────────────────────────────────────

export interface BraveBackendConfig {
  /** Brave Search API endpoint. */
  endpoint: string;
  /** Bearer token for authentication. */
  apiKey: string;
}

const DEFAULT_BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";

// ── Backend factory ─────────────────────────────────────────────

export function createBraveBackend(config: BraveBackendConfig): WebSearchBackend {
  return {
    name: "brave",

    async search(request: NormalizedWebSearchRequest): Promise<WebSearchBackendOutcome> {
      const url = new URL(config.endpoint);
      url.searchParams.set("q", request.query);
      url.searchParams.set("count", String(request.maxResults));

      const country = mapRegion(request.region);
      if (country) url.searchParams.set("country", country);

      const searchLang = mapLanguage(request.language);
      if (searchLang) url.searchParams.set("search_lang", searchLang);

      const freshness = mapFreshness(request.freshness);
      if (freshness) url.searchParams.set("freshness", freshness);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeoutMs);

      try {
        const response = await fetch(url.toString(), {
          method: "GET",
          headers: {
            Accept: "application/json",
            "Accept-Encoding": "gzip",
            "X-Subscription-Token": config.apiKey,
          },
          signal: controller.signal,
        });

        if (!response.ok) {
          const body = await response.text().catch((error: unknown) => {
            log.debug("web_search: couldn't read the brave error body", { error });
            return "";
          });
          if (response.status === 401 || response.status === 403) {
            return {
              ok: false,
              error: {
                code: "auth_failed",
                message: `Brave API auth failed (${response.status}): ${body || response.statusText}`,
                provider: "brave",
              },
            };
          }
          if (response.status === 429) {
            return {
              ok: false,
              error: {
                code: "rate_limited",
                message: `Brave API rate limited (429): ${body || response.statusText}`,
                provider: "brave",
                retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
              },
            };
          }
          return {
            ok: false,
            error: {
              code: "backend_error",
              message: `Brave API error (${response.status}): ${body || response.statusText}`,
              provider: "brave",
            },
          };
        }

        const json = (await response.json()) as BraveSearchResponse;
        const webResults = json.web?.results ?? [];

        const results: WebSearchResultItem[] = webResults
          .filter((r): r is BraveWebResult & { url: string } => typeof r.url === "string")
          .map((r, i) => {
            const item: WebSearchResultItem = {
              url: r.url,
              title: r.title ?? "",
              snippet: r.description ?? "",
              rank: i + 1,
            };
            if (r.page_age) item.published_at = r.page_age;
            return item;
          });

        return { ok: true, result: { results } };
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") {
          return {
            ok: false,
            error: {
              code: "timeout",
              message: `Brave search timed out after ${request.timeoutMs}ms`,
              provider: "brave",
            },
          };
        }
        log.warn("brave search network error", { error: err });
        return {
          ok: false,
          error: {
            code: "backend_error",
            message: `Brave search failed: ${(err as Error).message}`,
            provider: "brave",
          },
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export { DEFAULT_BRAVE_ENDPOINT };
