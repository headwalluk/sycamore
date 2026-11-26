import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSearXNGBackend } from "../src/tools/web-search/backends/searxng.js";
import type { NormalizedWebSearchRequest } from "../src/tools/web-search/types.js";

// ── Fixture server ──────────────────────────────────────────────

interface FixtureRoute {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  handler?: (
    url: URL,
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ) => void;
}

function startFixtureServer(routes: Record<string, FixtureRoute>): Promise<{
  server: Server;
  base: string;
}> {
  return new Promise((resolveReady) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost`);
      const route = routes[url.pathname];
      if (!route) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      if (route.handler) {
        route.handler(url, req, res);
        return;
      }
      res.statusCode = route.status ?? 200;
      for (const [k, v] of Object.entries(route.headers ?? {})) {
        res.setHeader(k, v);
      }
      res.end(route.body ?? "");
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolveReady({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

// ── SearXNG mock responses ──────────────────────────────────────

const SEARXNG_SUCCESS_RESPONSE = JSON.stringify({
  results: [
    {
      url: "https://example.com/result1",
      title: "SearXNG Result 1",
      content: "First result from SearXNG",
      publishedDate: "2026-04-09T12:00:00Z",
    },
    {
      url: "https://example.com/result2",
      title: "SearXNG Result 2",
      content: "Second result from SearXNG",
    },
    {
      url: "https://example.com/result3",
      title: "SearXNG Result 3",
      content: "Third result from SearXNG",
    },
  ],
});

// ── Test helpers ────────────────────────────────────────────────

function makeRequest(
  overrides: Partial<NormalizedWebSearchRequest> = {},
): NormalizedWebSearchRequest {
  return {
    query: "test query",
    maxResults: 10,
    timeoutMs: 5000,
    ...overrides,
  };
}

// ── Tests ───────────────────────────────────────────────────────

describe("searxng web_search backend", () => {
  let server: Server;
  let base: string;
  let lastRequestUrl: URL | undefined;

  beforeAll(async () => {
    const fixture = await startFixtureServer({
      "/search": {
        handler: (url, unusedReq, res) => {
          lastRequestUrl = url;
          res.setHeader("Content-Type", "application/json");
          res.end(SEARXNG_SUCCESS_RESPONSE);
        },
      },
      "/rate-limited/search": {
        status: 429,
        body: "Too Many Requests",
      },
      "/error/search": {
        status: 500,
        body: "Internal Server Error",
      },
      "/slow/search": {
        handler: (unusedUrl, unusedReq, res) => {
          setTimeout(() => {
            res.statusCode = 200;
            res.end(SEARXNG_SUCCESS_RESPONSE);
          }, 10_000);
        },
      },
    });
    server = fixture.server;
    base = fixture.base;
  });

  afterAll(() => {
    server?.close();
  });

  it("returns mapped search results on success", async () => {
    const backend = createSearXNGBackend({ endpoint: base });
    const outcome = await backend.search(makeRequest());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.result.results).toHaveLength(3);
    expect(outcome.result.results[0]).toEqual({
      url: "https://example.com/result1",
      title: "SearXNG Result 1",
      snippet: "First result from SearXNG",
      rank: 1,
      published_at: "2026-04-09T12:00:00Z",
    });
    expect(outcome.result.results[1].rank).toBe(2);
    expect(outcome.result.results[1].published_at).toBeUndefined();
  });

  it("sends format=json in the request", async () => {
    const backend = createSearXNGBackend({ endpoint: base });
    await backend.search(makeRequest());
    expect(lastRequestUrl?.searchParams.get("format")).toBe("json");
  });

  it("sends query as q parameter", async () => {
    const backend = createSearXNGBackend({ endpoint: base });
    await backend.search(makeRequest({ query: "hello world" }));
    expect(lastRequestUrl?.searchParams.get("q")).toBe("hello world");
  });

  it("maps language and region to SearXNG language parameter", async () => {
    const backend = createSearXNGBackend({ endpoint: base });
    await backend.search(makeRequest({ language: "en", region: "GB" }));
    expect(lastRequestUrl?.searchParams.get("language")).toBe("en-GB");
  });

  it("sends language alone when region is absent", async () => {
    const backend = createSearXNGBackend({ endpoint: base });
    await backend.search(makeRequest({ language: "fr" }));
    expect(lastRequestUrl?.searchParams.get("language")).toBe("fr");
  });

  it("maps freshness to SearXNG time_range parameter", async () => {
    const backend = createSearXNGBackend({ endpoint: base });
    await backend.search(makeRequest({ freshness: "month" }));
    expect(lastRequestUrl?.searchParams.get("time_range")).toBe("month");
  });

  it("omits optional parameters when not set", async () => {
    const backend = createSearXNGBackend({ endpoint: base });
    await backend.search(makeRequest());
    expect(lastRequestUrl?.searchParams.has("language")).toBe(false);
    expect(lastRequestUrl?.searchParams.has("time_range")).toBe(false);
  });

  it("slices results to maxResults", async () => {
    const backend = createSearXNGBackend({ endpoint: base });
    const outcome = await backend.search(makeRequest({ maxResults: 2 }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.results).toHaveLength(2);
    expect(outcome.result.results[0].rank).toBe(1);
    expect(outcome.result.results[1].rank).toBe(2);
  });

  it("maps 429 to rate_limited error", async () => {
    const backend = createSearXNGBackend({ endpoint: `${base}/rate-limited` });
    const outcome = await backend.search(makeRequest());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("rate_limited");
    expect(outcome.error.provider).toBe("searxng");
  });

  it("maps 5xx to backend_error", async () => {
    const backend = createSearXNGBackend({ endpoint: `${base}/error` });
    const outcome = await backend.search(makeRequest());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("backend_error");
  });

  it("maps timeout to timeout error", async () => {
    const backend = createSearXNGBackend({ endpoint: `${base}/slow` });
    const outcome = await backend.search(makeRequest({ timeoutMs: 50 }));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("timeout");
  });

  it("handles empty results array gracefully", async () => {
    const fixture = await startFixtureServer({
      "/search": {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ results: [] }),
      },
    });
    try {
      const backend = createSearXNGBackend({ endpoint: fixture.base });
      const outcome = await backend.search(makeRequest());
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.results).toEqual([]);
    } finally {
      fixture.server.close();
    }
  });

  it("handles missing results field gracefully", async () => {
    const fixture = await startFixtureServer({
      "/search": {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    });
    try {
      const backend = createSearXNGBackend({ endpoint: fixture.base });
      const outcome = await backend.search(makeRequest());
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.results).toEqual([]);
    } finally {
      fixture.server.close();
    }
  });

  it("strips trailing slashes from endpoint", async () => {
    const backend = createSearXNGBackend({ endpoint: `${base}///` });
    const outcome = await backend.search(makeRequest());
    expect(outcome.ok).toBe(true);
  });
});
