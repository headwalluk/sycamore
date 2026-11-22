import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CallThrottle,
  parseRetryAfterMs,
  searchWithRateLimit,
} from "../src/tools/web-search/rate-limit.js";
import type {
  NormalizedWebSearchRequest,
  WebSearchBackend,
  WebSearchBackendOutcome,
} from "../src/tools/web-search/types.js";

const REQUEST: NormalizedWebSearchRequest = {
  query: "test",
  maxResults: 10,
  timeoutMs: 15000,
};

const SUCCESS: WebSearchBackendOutcome = { ok: true, result: { results: [] } };

function rateLimited(retryAfterMs?: number): WebSearchBackendOutcome {
  return {
    ok: false,
    error: { code: "rate_limited", message: "429", provider: "fake", retryAfterMs },
  };
}

const BACKEND_ERROR: WebSearchBackendOutcome = {
  ok: false,
  error: { code: "backend_error", message: "boom", provider: "fake" },
};

/** A backend that returns a scripted sequence of outcomes and counts calls. */
function fakeBackend(outcomes: WebSearchBackendOutcome[]): WebSearchBackend & { calls: number } {
  const backend = {
    name: "fake",
    calls: 0,
    async search(): Promise<WebSearchBackendOutcome> {
      const outcome = outcomes[backend.calls] ?? outcomes[outcomes.length - 1];
      backend.calls += 1;
      return outcome;
    },
  };
  return backend;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("parseRetryAfterMs", () => {
  it("returns undefined for an absent or empty header", () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs("")).toBeUndefined();
    expect(parseRetryAfterMs("   ")).toBeUndefined();
  });

  it("parses the delta-seconds form into milliseconds", () => {
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs("5")).toBe(5000);
    expect(parseRetryAfterMs("  30 ")).toBe(30000);
  });

  it("parses the HTTP-date form as time remaining until that instant", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    expect(parseRetryAfterMs("2030-01-01T00:00:10Z")).toBe(10000);
  });

  it("clamps a past HTTP-date to zero", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    expect(parseRetryAfterMs("2029-12-31T23:59:50Z")).toBe(0);
  });

  it("returns undefined for an unparseable value", () => {
    expect(parseRetryAfterMs("soon")).toBeUndefined();
  });
});

describe("CallThrottle", () => {
  it("never waits when the interval is zero", async () => {
    const throttle = new CallThrottle(0);
    // Real timers — if it tried to wait, this would hang the test.
    await throttle.wait();
    await throttle.wait();
  });

  it("does not delay the first call", async () => {
    vi.useFakeTimers();
    const throttle = new CallThrottle(500);
    // The first call schedules no timer, so awaiting it resolves on the
    // microtask queue alone. If it (wrongly) tried to wait, this await
    // would hang under fake timers and the test would time out.
    await throttle.wait();
  });

  it("waits out the remainder of the interval on a bursty second call", async () => {
    vi.useFakeTimers();
    const throttle = new CallThrottle(500);

    await throttle.wait(); // first call: starts the clock, no wait
    await vi.advanceTimersByTimeAsync(100); // 100ms elapses naturally

    let resolved = false;
    const pending = throttle.wait().then(() => {
      resolved = true;
    });

    // 400ms still owed; not yet resolved.
    await vi.advanceTimersByTimeAsync(399);
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(resolved).toBe(true);
  });
});

describe("searchWithRateLimit", () => {
  const noThrottle = () => new CallThrottle(0);
  const instant = { maxRetries: 1, backoffMs: 0 };

  it("returns immediately on success without retrying", async () => {
    const backend = fakeBackend([SUCCESS]);
    const outcome = await searchWithRateLimit(backend, REQUEST, noThrottle(), instant);
    expect(outcome.ok).toBe(true);
    expect(backend.calls).toBe(1);
  });

  it("retries a rate-limited call and returns the subsequent success", async () => {
    const backend = fakeBackend([rateLimited(), SUCCESS]);
    const outcome = await searchWithRateLimit(backend, REQUEST, noThrottle(), instant);
    expect(outcome.ok).toBe(true);
    expect(backend.calls).toBe(2);
  });

  it("gives up and surfaces the rate-limit error once retries are exhausted", async () => {
    const backend = fakeBackend([rateLimited()]);
    const outcome = await searchWithRateLimit(backend, REQUEST, noThrottle(), {
      maxRetries: 2,
      backoffMs: 0,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? null : outcome.error.code).toBe("rate_limited");
    expect(backend.calls).toBe(3); // 1 initial + 2 retries
  });

  it("does not retry a non-rate-limit error", async () => {
    const backend = fakeBackend([BACKEND_ERROR]);
    const outcome = await searchWithRateLimit(backend, REQUEST, noThrottle(), instant);
    expect(outcome.ok).toBe(false);
    expect(backend.calls).toBe(1);
  });

  it("never retries when maxRetries is zero", async () => {
    const backend = fakeBackend([rateLimited(), SUCCESS]);
    const outcome = await searchWithRateLimit(backend, REQUEST, noThrottle(), {
      maxRetries: 0,
      backoffMs: 0,
    });
    expect(outcome.ok).toBe(false);
    expect(backend.calls).toBe(1);
  });

  it("honours a server-advised Retry-After over the configured backoff", async () => {
    vi.useFakeTimers();
    const backend = fakeBackend([rateLimited(3000), SUCCESS]);

    let settled = false;
    const pending = searchWithRateLimit(backend, REQUEST, new CallThrottle(0), {
      maxRetries: 1,
      backoffMs: 100, // would be far quicker than the 3s the server asked for
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    // After the configured backoff (100ms) the retry must NOT have fired yet.
    await vi.advanceTimersByTimeAsync(100);
    expect(backend.calls).toBe(1);
    expect(settled).toBe(false);

    // Once the full Retry-After elapses, the retry fires and succeeds.
    await vi.advanceTimersByTimeAsync(2900);
    const outcome = await pending;
    expect(outcome.ok).toBe(true);
    expect(backend.calls).toBe(2);
    expect(settled).toBe(true);
  });
});
