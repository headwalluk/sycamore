/**
 * Rate-limit handling for `web_search`: a minimum-interval throttle
 * between calls, plus retry-with-backoff on backend 429s.
 *
 * Tool calls dispatch strictly sequentially (one tool per dispatch-loop
 * iteration — see `src/chat/dispatch.ts`), so a single last-call
 * timestamp is sufficient here; no async mutex or sliding window is
 * needed.
 */

import { log } from "../../lib/log.js";
import type {
  NormalizedWebSearchRequest,
  WebSearchBackend,
  WebSearchBackendOutcome,
} from "./types.js";

const MS_PER_SECOND = 1000;

/** Resolve after `ms` milliseconds. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse an HTTP `Retry-After` header into milliseconds. Per RFC 9110 the
 * value is either a non-negative integer count of seconds (`delta-seconds`)
 * or an HTTP-date. Returns `undefined` when the header is absent or
 * unparseable, so callers fall back to a configured backoff.
 */
export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed === "") return undefined;

  // delta-seconds form: a bare non-negative integer.
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * MS_PER_SECOND;
  }

  // HTTP-date form: wait until that instant (never negative).
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  const remaining = dateMs - Date.now();
  return remaining > 0 ? remaining : 0;
}

/**
 * Minimum-interval throttle. Ensures at least `minIntervalMs` elapses
 * between the *starts* of consecutive searches: a naturally-spaced search
 * pays nothing, a burst waits out the remainder. A non-positive interval
 * disables the throttle entirely.
 */
export class CallThrottle {
  private readonly minIntervalMs: number;
  /** Timestamp of the last call's start; `undefined` until the first call. */
  private lastCallAt: number | undefined;

  constructor(minIntervalMs: number) {
    this.minIntervalMs = minIntervalMs;
  }

  /** Block until the configured minimum interval since the last call has elapsed. */
  async wait(): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    if (this.lastCallAt !== undefined) {
      const remaining = this.minIntervalMs - (Date.now() - this.lastCallAt);
      if (remaining > 0) {
        log.debug("web_search throttle waiting", { remainingMs: remaining });
        await delay(remaining);
      }
    }
    this.lastCallAt = Date.now();
  }
}

/** Tunables for {@link searchWithRateLimit}. */
export interface RateLimitOptions {
  /** Maximum number of retries after an initial `rate_limited` outcome. */
  maxRetries: number;
  /** Fallback backoff when the backend didn't surface a `Retry-After`. */
  backoffMs: number;
}

/**
 * Run a search through the throttle, then retry on `rate_limited` outcomes
 * up to `maxRetries` times. Each retry waits the server-advised
 * `Retry-After` (when the backend surfaced one) or `backoffMs` otherwise.
 * Successes and non-rate-limit errors return immediately and are not
 * retried.
 */
export async function searchWithRateLimit(
  backend: WebSearchBackend,
  request: NormalizedWebSearchRequest,
  throttle: CallThrottle,
  options: RateLimitOptions,
): Promise<WebSearchBackendOutcome> {
  await throttle.wait();

  let outcome = await backend.search(request);
  let attempt = 0;

  while (!outcome.ok && outcome.error.code === "rate_limited" && attempt < options.maxRetries) {
    attempt += 1;
    const backoffMs = outcome.error.retryAfterMs ?? options.backoffMs;
    log.warn("web_search rate limited; backing off and retrying", {
      backend: backend.name,
      attempt,
      maxRetries: options.maxRetries,
      backoffMs,
      query: request.query,
    });
    await delay(backoffMs);
    outcome = await backend.search(request);
  }

  return outcome;
}
