import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBraveBackend } from "../src/tools/web-search/backends/brave.js";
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

// ── Brave API mock responses ────────────────────────────────────

const BRAVE_SUCCESS_RESPONSE = JSON.stringify({
  web: {
    results: [
      {
        url: "https://example.com/page1",
        title: "Example Page 1",
        description: "First result snippet",
        page_age: "2026-04-10",
      },
      {
        url: "https://example.com/page2",
        title: "Example Page 2",
        description: "Second result snippet",
      },
    ],
  },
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

describe("brave web_search backend", () => {
  let server: Server;
  let base: string;
  let lastRequestUrl: URL | undefined;
  let lastRequestHeaders: Record<string, string | string[] | undefined> = {};

  beforeAll(async () => {
    const fixture = await startFixtureServer({
      "/res/v1/web/search": {
        handler: (url, req, res) => {
          lastRequestUrl = url;
          lastRequestHeaders = { ...req.headers };
          res.setHeader("Content-Type", "application/json");
          res.end(BRAVE_SUCCESS_RESPONSE);
        },
      },
      "/auth-fail": {
        status: 401,
        body: "Unauthorized",
      },
      "/rate-limited": {
        status: 429,
        body: "Too Many Requests",
      },
      "/server-error": {
        status: 500,
        body: "Internal Server Error",
      },
      "/slow": {
        handler: (unusedUrl, unusedReq, res) => {
          // Never respond — let timeout trigger.
          setTimeout(() => {
            res.statusCode = 200;
            res.end(BRAVE_SUCCESS_RESPONSE);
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
    const backend = createBraveBackend({
      endpoint: `${base}/res/v1/web/search`,
      apiKey: "test-key",
    });
    const outcome = await backend.search(makeRequest());

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.result.results).toHaveLength(2);
    expect(outcome.result.results[0]).toEqual({
      url: "https://example.com/page1",
      title: "Example Page 1",
      snippet: "First result snippet",
      rank: 1,
      published_at: "2026-04-10",
    });
    expect(outcome.result.results[1]).toEqual({
      url: "https://example.com/page2",
      title: "Example Page 2",
      snippet: "Second result snippet",
      rank: 2,
    });
  });

  it("sends the API key as X-Subscription-Token header", async () => {
    const backend = createBraveBackend({
      endpoint: `${base}/res/v1/web/search`,
      apiKey: "my-secret-key",
    });
    await backend.search(makeRequest());
    expect(lastRequestHeaders["x-subscription-token"]).toBe("my-secret-key");
  });

  it("sends query and count as URL parameters", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/res/v1/web/search`, apiKey: "key" });
    await backend.search(makeRequest({ query: "hello world", maxResults: 5 }));
    expect(lastRequestUrl?.searchParams.get("q")).toBe("hello world");
    expect(lastRequestUrl?.searchParams.get("count")).toBe("5");
  });

  it("maps region to Brave country parameter", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/res/v1/web/search`, apiKey: "key" });
    await backend.search(makeRequest({ region: "gb" }));
    expect(lastRequestUrl?.searchParams.get("country")).toBe("GB");
  });

  it("maps language to Brave search_lang parameter", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/res/v1/web/search`, apiKey: "key" });
    await backend.search(makeRequest({ language: "fr" }));
    expect(lastRequestUrl?.searchParams.get("search_lang")).toBe("fr");
  });

  it("maps freshness filter to Brave parameter", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/res/v1/web/search`, apiKey: "key" });
    await backend.search(makeRequest({ freshness: "week" }));
    expect(lastRequestUrl?.searchParams.get("freshness")).toBe("pw");
  });

  it("omits optional parameters when not set", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/res/v1/web/search`, apiKey: "key" });
    await backend.search(
      makeRequest({ region: undefined, language: undefined, freshness: undefined }),
    );
    expect(lastRequestUrl?.searchParams.has("country")).toBe(false);
    expect(lastRequestUrl?.searchParams.has("search_lang")).toBe(false);
    expect(lastRequestUrl?.searchParams.has("freshness")).toBe(false);
  });

  it("maps 401 to auth_failed error", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/auth-fail`, apiKey: "bad-key" });
    const outcome = await backend.search(makeRequest());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("auth_failed");
    expect(outcome.error.provider).toBe("brave");
  });

  it("maps 429 to rate_limited error", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/rate-limited`, apiKey: "key" });
    const outcome = await backend.search(makeRequest());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("rate_limited");
  });

  it("maps 5xx to backend_error", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/server-error`, apiKey: "key" });
    const outcome = await backend.search(makeRequest());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("backend_error");
  });

  it("maps timeout to timeout error", async () => {
    const backend = createBraveBackend({ endpoint: `${base}/slow`, apiKey: "key" });
    const outcome = await backend.search(makeRequest({ timeoutMs: 50 }));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("timeout");
  });

  it("handles empty web.results gracefully", async () => {
    const fixture = await startFixtureServer({
      "/res/v1/web/search": {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ web: { results: [] } }),
      },
    });
    try {
      const backend = createBraveBackend({
        endpoint: `${fixture.base}/res/v1/web/search`,
        apiKey: "key",
      });
      const outcome = await backend.search(makeRequest());
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.results).toEqual([]);
    } finally {
      fixture.server.close();
    }
  });

  it("handles missing web field gracefully", async () => {
    const fixture = await startFixtureServer({
      "/res/v1/web/search": {
        status: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    });
    try {
      const backend = createBraveBackend({
        endpoint: `${fixture.base}/res/v1/web/search`,
        apiKey: "key",
      });
      const outcome = await backend.search(makeRequest());
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.results).toEqual([]);
    } finally {
      fixture.server.close();
    }
  });
});
