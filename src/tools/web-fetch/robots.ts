/**
 * Robots.txt cache + allowlist check for `web_fetch`.
 *
 * Fetches `/robots.txt` once per origin and caches the parsed rule set
 * for a bounded TTL. On fetch failure (404, timeout, DNS error) we
 * treat the origin as "no rules" — the internet-wide convention that
 * a missing or unreachable robots.txt means unrestricted. 5xx responses
 * get the same treatment rather than blocking every fetch forever.
 *
 * Parser: `robots-parser` (spec-compliant, wildcard support, zero deps).
 */

import { createRequire } from "node:module";
import { log } from "../../lib/log.js";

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

export interface RobotsCacheOptions {
  ttlMs?: number;
  fetchTimeoutMs?: number;
  /** Injection seam for tests — defaults to `globalThis.fetch`. */
  fetcher?: typeof globalThis.fetch;
}

export class RobotsCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly fetcher: typeof globalThis.fetch;

  constructor(options: RobotsCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.fetcher = options.fetcher ?? globalThis.fetch;
  }

  /**
   * Return whether `userAgent` is allowed to fetch `url` per the origin's
   * robots.txt. Network and parse failures return `{allowed: true}` with
   * a reason noted — the web-wide convention is that unreachable rules
   * equal no rules.
   */
  async isAllowed(url: string, userAgent: string): Promise<RobotsDecision> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      // Should not happen at this layer — the tool validates URLs first.
      return { allowed: true, reason: "invalid-url" };
    }

    const origin = parsed.origin;
    const rules = await this.getRules(origin);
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
      this.entries.delete(origin);
    } else {
      this.entries.clear();
    }
  }

  // ── Internal ───────────────────────────────────────────────────

  private async getRules(origin: string): Promise<RobotsRules | undefined> {
    const cached = this.entries.get(origin);
    const now = Date.now();
    if (cached && now - cached.fetchedAt < this.ttlMs) {
      return cached.rules;
    }

    const fetched = await this.fetchAndParse(origin);
    if (fetched) {
      this.entries.set(origin, { rules: fetched, fetchedAt: now });
    } else {
      // Negative cache the "no rules" outcome so we don't re-fetch on
      // every web_fetch call. The TTL limits how long a transient
      // network blip can hide a newly-added robots.txt.
      const emptyRules = robotsParser(`${origin}/robots.txt`, "");
      this.entries.set(origin, { rules: emptyRules, fetchedAt: now });
    }
    return this.entries.get(origin)?.rules;
  }

  private async fetchAndParse(origin: string): Promise<RobotsRules | undefined> {
    const robotsUrl = `${origin}/robots.txt`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);

    try {
      const response = await this.fetcher(robotsUrl, {
        method: "GET",
        signal: controller.signal,
        redirect: "follow",
      });

      if (!response.ok) {
        log.debug("robots.txt unavailable", { origin, status: response.status });
        return undefined;
      }

      const text = await response.text();
      return robotsParser(robotsUrl, text);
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
