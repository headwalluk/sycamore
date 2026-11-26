/**
 * SearXNG backend for `web_search`.
 *
 * Connects to a self-hosted SearXNG instance via its JSON API.
 * No API key required — the operator provides the base endpoint URL
 * in `sycamore.toml` under `[web_search.searxng]`.
 *
 * SearXNG docs: https://docs.searxng.org/dev/search_api.html
 */

import { log } from "../../../lib/log.js";
import { parseRetryAfterMs } from "../rate-limit.js";
import type {
  NormalizedWebSearchRequest,
  WebSearchBackend,
  WebSearchBackendOutcome,
  WebSearchResultItem,
} from "../types.js";

// ── SearXNG API response shapes (subset we use) ─────────────────

interface SearXNGResult {
  url?: string;
  title?: string;
  content?: string; // snippet/description
  publishedDate?: string; // ISO-8601 when available
}

interface SearXNGResponse {
  results?: SearXNGResult[];
}

// ── Locale mapping ──────────────────────────────────────────────

/**
 * Map BCP-47 language + region to SearXNG's `language` parameter.
 * SearXNG accepts tags like `en-GB`, `fr-FR`, or just `en`.
 */
function mapLanguage(language: string | undefined, region: string | undefined): string | undefined {
  if (!language) return undefined;
  if (region) return `${language.toLowerCase()}-${region.toUpperCase()}`;
  return language.toLowerCase();
}

/**
 * Map the freshness filter to SearXNG's `time_range` parameter.
 * SearXNG accepts: `day`, `week`, `month`, `year`.
 */
function mapFreshness(
  freshness: "day" | "week" | "month" | "year" | undefined,
): string | undefined {
  // SearXNG uses the same strings we do.
  return freshness;
}

// ── Backend config ──────────────────────────────────────────────

export interface SearXNGBackendConfig {
  /** Base URL of the SearXNG instance (e.g. `https://searx.local`). */
  endpoint: string;
}

// ── Backend factory ─────────────────────────────────────────────

export function createSearXNGBackend(config: SearXNGBackendConfig): WebSearchBackend {
  return {
    name: "searxng",

    async search(request: NormalizedWebSearchRequest): Promise<WebSearchBackendOutcome> {
      // SearXNG's search endpoint is /search with format=json.
      const base = config.endpoint.replace(/\/+$/, "");
      const url = new URL(`${base}/search`);
      url.searchParams.set("q", request.query);
      url.searchParams.set("format", "json");

      // SearXNG doesn't have a direct "max results" param — it returns
      // a page of results. We request and then slice to maxResults.
      const language = mapLanguage(request.language, request.region);
      if (language) url.searchParams.set("language", language);

      const timeRange = mapFreshness(request.freshness);
      if (timeRange) url.searchParams.set("time_range", timeRange);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeoutMs);

      try {
        const response = await fetch(url.toString(), {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });

        if (!response.ok) {
          const body = await response.text().catch((error: unknown) => {
            log.debug("web_search: couldn't read the searxng error body", { error });
            return "";
          });
          if (response.status === 429) {
            return {
              ok: false,
              error: {
                code: "rate_limited",
                message: `SearXNG rate limited (429): ${body || response.statusText}`,
                provider: "searxng",
                retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
              },
            };
          }
          return {
            ok: false,
            error: {
              code: "backend_error",
              message: `SearXNG error (${response.status}): ${body || response.statusText}`,
              provider: "searxng",
            },
          };
        }

        const json = (await response.json()) as SearXNGResponse;
        const rawResults = json.results ?? [];

        const results: WebSearchResultItem[] = rawResults
          .filter((r): r is SearXNGResult & { url: string } => typeof r.url === "string")
          .slice(0, request.maxResults)
          .map((r, i) => {
            const item: WebSearchResultItem = {
              url: r.url,
              title: r.title ?? "",
              snippet: r.content ?? "",
              rank: i + 1,
            };
            if (r.publishedDate) item.published_at = r.publishedDate;
            return item;
          });

        return { ok: true, result: { results } };
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "AbortError") {
          return {
            ok: false,
            error: {
              code: "timeout",
              message: `SearXNG search timed out after ${request.timeoutMs}ms`,
              provider: "searxng",
            },
          };
        }
        log.warn("searxng search network error", { error: err });
        return {
          ok: false,
          error: {
            code: "backend_error",
            message: `SearXNG search failed: ${(err as Error).message}`,
            provider: "searxng",
          },
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
