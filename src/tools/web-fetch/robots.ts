/**
 * Robots.txt cache + allowlist check for `web_fetch`.
 *
 * Fetches `/robots.txt` once per origin and caches the parsed rule set
 * for a bounded TTL. On fetch failure (404, timeout, DNS error) we
 * treat the origin as "no rules" — the internet-wide convention that
 * a missing or unreachable robots.txt means unrestricted. 5xx responses
 * get the same treatment rather than blocking every fetch forever.
 *
 * The fetch goes through the same guarded request as the page itself, so
 * robots.txt and its redirects can't reach an internal address the page
 * couldn't, and it reads at most `ROBOTS_MAX_BYTES`.
 *
 * Parser: `robots-parser` (spec-compliant, wildcard support, zero deps).
 */

import { createRequire } from "node:module";
import { log } from "../../lib/log.js";
import { followRedirects, readBodyWithCap } from "./guarded-request.js";
import { rethrowUnlessInvalidUrl } from "../../lib/expected-errors.js";

// ── Types ────────────────────────────────────────────────────────

// `robots-parser` ships an awkward type declaration: the module itself
// is declared with no types, and the function lives in the global
// scope. We import it through `createRequire` and give it a correct
// local type rather than fight the bundled d.ts.
interface RobotsRules {
  isAllowed(url: string, userAgent?: string): boolean | undefined;
}
type RobotsParserFn = (robotsUrl: string, content: string) => RobotsRules;
const require_ = createRequire(import.meta.url);
const robotsParser: RobotsParserFn = require_("robots-parser");

interface CacheEntry {
  rules: RobotsRules;
  fetchedAt: number;
}

/** Outcome of an allowlist check. `reason` is populated on deny. */
export interface RobotsDecision {
  allowed: boolean;
  reason?: string;
}

// ── Cache ────────────────────────────────────────────────────────

const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_FETCH_TIMEOUT_MS = 5_000;
/** Google reads the first 500 KiB of a robots.txt; we stop at 512 KiB. */
const ROBOTS_MAX_BYTES = 512 * 1024;
const ROBOTS_MAX_REDIRECTS = 5;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;

/** What a robots.txt fetch returned. */
export interface RobotsResponse {
  status: number;
  text: string;
}

/** Fetches one robots.txt URL under the destination policy. */
export type RobotsFetcher = (
  robotsUrl: string,
  options: { signal: AbortSignal; allowInternal: boolean },
) => Promise<RobotsResponse>;

/** The real fetcher: guarded request, redirects re-checked, body capped. */
export const guardedRobotsFetcher: RobotsFetcher = async (robotsUrl, options) => {
  const followed = await followRedirects(robotsUrl, {
    headers: {},
    signal: options.signal,
    allowInternal: options.allowInternal,
    maxRedirects: ROBOTS_MAX_REDIRECTS,
  });
  if (!followed.ok) {
    throw new Error(followed.message);
  }
  const { buffer } = await readBodyWithCap(followed.response.body, ROBOTS_MAX_BYTES);
  return { status: followed.response.status, text: new TextDecoder("utf-8").decode(buffer) };
};

export interface RobotsCacheOptions {
  ttlMs?: number;
  fetchTimeoutMs?: number;
  /** Injection seam for tests — defaults to `guardedRobotsFetcher`. */
  fetcher?: RobotsFetcher;
}

export class RobotsCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly fetcher: RobotsFetcher;

  constructor(options: RobotsCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.fetcher = options.fetcher ?? guardedRobotsFetcher;
  }

  /**
   * Return whether `userAgent` is allowed to fetch `url` per the origin's
   * robots.txt. Network and parse failures return `{allowed: true}` with
   * a reason noted — the web-wide convention is that unreachable rules
   * equal no rules. `allowInternal` is the page fetch's own permission, so
   * robots.txt is held to the same destination policy.
   */
  async isAllowed(url: string, userAgent: string, allowInternal = false): Promise<RobotsDecision> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (error) {
      rethrowUnlessInvalidUrl(error);
      // Should not happen at this layer — the tool validates URLs first.
      return { allowed: true, reason: "invalid-url" };
    }

    const origin = parsed.origin;
    const rules = await this.getRules(origin, allowInternal);
    if (!rules) {
      return { allowed: true, reason: "no-rules" };
    }

    const verdict = rules.isAllowed(url, userAgent);
    // `robots-parser` returns `undefined` when no rule matches; treat as allowed.
    if (verdict === false) {
      return {
        allowed: false,
        reason: `robots.txt on ${origin} disallows this path for "${userAgent}"`,
      };
    }
    return { allowed: true };
  }

  /**
   * Force a cache eviction. Mainly useful for tests and for a future
   * admin tool ("I just updated robots.txt, re-read it").
   */
  invalidate(origin?: string): void {
    if (origin) {
      this.entries.delete(`public ${origin}`);
      this.entries.delete(`internal ${origin}`);
    } else {
      this.entries.clear();
    }
  }

  // ── Internal ───────────────────────────────────────────────────

  private async getRules(origin: string, allowInternal: boolean): Promise<RobotsRules | undefined> {
    // Keyed by permission too: a fetch refused under the policy must not
    // stand in for one that was allowed.
    const cacheKey = `${allowInternal ? "internal" : "public"} ${origin}`;
    const cached = this.entries.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.fetchedAt < this.ttlMs) {
      return cached.rules;
    }

    const fetched = await this.fetchAndParse(origin, allowInternal);
    if (fetched) {
      this.entries.set(cacheKey, { rules: fetched, fetchedAt: now });
    } else {
      // Negative cache the "no rules" outcome so we don't re-fetch on
      // every web_fetch call. The TTL limits how long a transient
      // network blip can hide a newly-added robots.txt.
      const emptyRules = robotsParser(`${origin}/robots.txt`, "");
      this.entries.set(cacheKey, { rules: emptyRules, fetchedAt: now });
    }
    return this.entries.get(cacheKey)?.rules;
  }

  private async fetchAndParse(
    origin: string,
    allowInternal: boolean,
  ): Promise<RobotsRules | undefined> {
    const robotsUrl = `${origin}/robots.txt`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);

    try {
      const response = await this.fetcher(robotsUrl, { signal: controller.signal, allowInternal });

      const isOk = response.status >= HTTP_OK_MIN && response.status <= HTTP_OK_MAX;
      if (!isOk) {
        log.debug("robots.txt unavailable", { origin, status: response.status });
        return undefined;
      }

      return robotsParser(robotsUrl, response.text);
    } catch (err: unknown) {
      log.debug("robots.txt fetch failed", {
        origin,
        error: (err as Error).message,
      });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
