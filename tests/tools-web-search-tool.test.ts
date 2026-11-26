import { describe, expect, it } from "vitest";
import {
  createWebSearchTool,
  WEB_SEARCH_DEFAULTS,
  type WebSearchToolConfig,
} from "../src/tools/web-search/tool.js";
import type {
  NormalizedWebSearchRequest,
  WebSearchBackend,
  WebSearchBackendOutcome,
} from "../src/tools/web-search/types.js";

const ctx = { env: "development" as const, flow: "conversation" as const };

function makeConfig(overrides: Partial<WebSearchToolConfig> = {}): WebSearchToolConfig {
  return { ...WEB_SEARCH_DEFAULTS, ...overrides };
}

function makeStubBackend(overrides: Partial<WebSearchBackend> = {}): WebSearchBackend {
  return {
    name: "stub",
    async search(unusedReq: NormalizedWebSearchRequest): Promise<WebSearchBackendOutcome> {
      return {
        ok: true,
        result: {
          results: [
            {
              url: "https://example.com/",
              title: "Example",
              snippet: "An example page",
              rank: 1,
            },
          ],
        },
      };
    },
    ...overrides,
  };
}

describe("web_search tool", () => {
  it("returns search results on success", async () => {
    const tool = createWebSearchTool(makeStubBackend(), makeConfig());
    const result = await tool.handler({ query: "test query" }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.query).toBe("test query");
    expect(result.content.results).toHaveLength(1);
    expect(result.content.results[0].url).toBe("https://example.com/");
    expect(result.content.provider).toBe("stub");
    expect(result.content.fetched_at).toBeTruthy();
    expect(result.content.fetched_local).toMatch(
      /^[A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/,
    );
  });

  it("rejects an empty query", async () => {
    const tool = createWebSearchTool(makeStubBackend(), makeConfig());
    const result = await tool.handler({ query: "" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("missing_query");
  });

  it("rejects a whitespace-only query", async () => {
    const tool = createWebSearchTool(makeStubBackend(), makeConfig());
    const result = await tool.handler({ query: "   " }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("missing_query");
  });

  it("caps max_results to the hard maximum", async () => {
    let capturedRequest: NormalizedWebSearchRequest | undefined;
    const backend = makeStubBackend({
      async search(req) {
        capturedRequest = req;
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(backend, makeConfig({ hardMaxResults: 10 }));
    await tool.handler({ query: "test", max_results: 50 }, ctx);
    expect(capturedRequest?.maxResults).toBe(10);
  });

  it("uses default max_results when not specified", async () => {
    let capturedRequest: NormalizedWebSearchRequest | undefined;
    const backend = makeStubBackend({
      async search(req) {
        capturedRequest = req;
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(backend, makeConfig({ defaultMaxResults: 7 }));
    await tool.handler({ query: "test" }, ctx);
    expect(capturedRequest?.maxResults).toBe(7);
  });

  it("clamps max_results to at least 1", async () => {
    let capturedRequest: NormalizedWebSearchRequest | undefined;
    const backend = makeStubBackend({
      async search(req) {
        capturedRequest = req;
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(backend, makeConfig());
    await tool.handler({ query: "test", max_results: -5 }, ctx);
    expect(capturedRequest?.maxResults).toBe(1);
  });

  it("passes per-call region override to the backend", async () => {
    let capturedRequest: NormalizedWebSearchRequest | undefined;
    const backend = makeStubBackend({
      async search(req) {
        capturedRequest = req;
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(backend, makeConfig());
    await tool.handler({ query: "test", region: "de" }, ctx);
    expect(capturedRequest?.region).toBe("de");
  });

  it("derives language and region from context locale", async () => {
    let capturedRequest: NormalizedWebSearchRequest | undefined;
    const backend = makeStubBackend({
      async search(req) {
        capturedRequest = req;
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(backend, makeConfig());
    await tool.handler({ query: "test" }, { ...ctx, locale: "fr-FR" });
    expect(capturedRequest?.language).toBe("fr");
    expect(capturedRequest?.region).toBe("FR");
  });

  it("per-call region takes precedence over locale-derived region", async () => {
    let capturedRequest: NormalizedWebSearchRequest | undefined;
    const backend = makeStubBackend({
      async search(req) {
        capturedRequest = req;
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(backend, makeConfig());
    await tool.handler({ query: "test", region: "us" }, { ...ctx, locale: "en-GB" });
    expect(capturedRequest?.region).toBe("us");
  });

  it("falls back to config defaultLocale when context.locale is absent", async () => {
    let capturedRequest: NormalizedWebSearchRequest | undefined;
    const backend = makeStubBackend({
      async search(req) {
        capturedRequest = req;
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(backend, makeConfig({ defaultLocale: "de-DE" }));
    await tool.handler({ query: "test" }, ctx);
    expect(capturedRequest?.language).toBe("de");
    expect(capturedRequest?.region).toBe("DE");
  });

  it("passes freshness filter through to the backend", async () => {
    let capturedRequest: NormalizedWebSearchRequest | undefined;
    const backend = makeStubBackend({
      async search(req) {
        capturedRequest = req;
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(backend, makeConfig());
    await tool.handler({ query: "test", freshness: "week" }, ctx);
    expect(capturedRequest?.freshness).toBe("week");
  });

  it("attaches side_effects on success", async () => {
    const tool = createWebSearchTool(makeStubBackend(), makeConfig());
    const result = await tool.handler({ query: "test query" }, ctx);
    expect(result.side_effects).toEqual([
      { kind: "web_search", detail: 'stub 1 results for "test query"' },
    ]);
  });

  it("maps backend errors to tool failures", async () => {
    const backend = makeStubBackend({
      async search() {
        return {
          ok: false,
          error: {
            code: "rate_limited",
            message: "Too many requests",
            provider: "stub",
          },
        };
      },
    });
    // Disable retries so a persistent 429 surfaces immediately (the
    // retry path itself is covered in tools-web-search-rate-limit.test.ts).
    const tool = createWebSearchTool(backend, makeConfig({ rateLimitRetries: 0 }));
    const result = await tool.handler({ query: "test" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("rate_limited");
    expect(result.error?.message).toBe("Too many requests");
  });

  it("retries a transient rate-limit through the handler and returns results", async () => {
    let calls = 0;
    const backend = makeStubBackend({
      async search() {
        calls += 1;
        if (calls === 1) {
          return { ok: false, error: { code: "rate_limited", message: "429", provider: "stub" } };
        }
        return { ok: true, result: { results: [] } };
      },
    });
    const tool = createWebSearchTool(
      backend,
      makeConfig({ rateLimitRetries: 1, rateLimitBackoffMs: 0 }),
    );
    const result = await tool.handler({ query: "test" }, ctx);
    expect(result.success).toBe(true);
    expect(calls).toBe(2);
  });

  it("tool metadata is correct", () => {
    const tool = createWebSearchTool(makeStubBackend(), makeConfig());
    expect(tool.name).toBe("web_search");
    expect(tool.category).toBe("web");
    expect(tool.capability_tags).toContain("network_egress");
    expect(tool.available_in).toContain("conversation");
    expect(tool.available_in).toContain("task_iteration");
    expect(tool.available_in).toContain("handler");
  });

  it("toCanonicalSchema() returns the expected shape", () => {
    const tool = createWebSearchTool(makeStubBackend(), makeConfig());
    const schema = tool.toCanonicalSchema();
    expect(schema.name).toBe("web_search");
    expect(schema.description).toBeTruthy();
    expect(schema.input_schema).toBeDefined();
  });
});
