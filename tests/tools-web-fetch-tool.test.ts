import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { vi } from "vitest";
import { RobotsCache } from "../src/tools/web-fetch/robots.js";
import {
  createWebFetchTool,
  isInternalAddress,
  WEB_FETCH_DEFAULTS,
  type WebFetchToolConfig,
} from "../src/tools/web-fetch/tool.js";
import type {
  NormalizedWebFetchRequest,
  WebFetchBackend,
  WebFetchBackendOutcome,
} from "../src/tools/web-fetch/types.js";

/** RobotsCache that never fetches the network — every origin is "no rules". */
function emptyRobotsCache(): RobotsCache {
  const fetcher = vi.fn(async () => new Response("", { status: 404 }));
  return new RobotsCache({ fetcher: fetcher as unknown as typeof fetch });
}

/** Build the tool with a stub robots cache so tests never hit the network. */
function buildTool(
  backend: WebFetchBackend,
  config: WebFetchToolConfig = makeConfig(),
  robotsCache: RobotsCache = emptyRobotsCache(),
) {
  return createWebFetchTool(backend, config, { robotsCache });
}

const ctx = { env: "development" as const, flow: "conversation" as const };

function makeStubBackend(overrides: Partial<WebFetchBackend> = {}): WebFetchBackend {
  return {
    name: "stub",
    async fetch(req: NormalizedWebFetchRequest): Promise<WebFetchBackendOutcome> {
      return {
        ok: true,
        result: {
          final_url: req.url,
          status: 200,
          content_type: "text/plain",
          content: `fetched ${req.url}`,
          bytes_fetched: 42,
          truncated: false,
        },
      };
    },
    ...overrides,
  };
}

function makeConfig(overrides: Partial<WebFetchToolConfig> = {}): WebFetchToolConfig {
  return { ...WEB_FETCH_DEFAULTS, ...overrides };
}

describe("isInternalAddress", () => {
  it.each([
    ["127.0.0.1", true],
    ["10.0.0.1", true],
    ["192.168.1.1", true],
    ["172.16.0.1", true],
    ["172.31.255.255", true],
    ["169.254.0.1", true],
    ["::1", true],
    ["fe80::1", true],
    ["fd00::1", true],
    ["::ffff:127.0.0.1", true],
    ["8.8.8.8", false],
    ["1.1.1.1", false],
    ["172.32.0.1", false],
    ["172.15.0.1", false],
    ["2001:4860:4860::8888", false],
  ])("%s → %s", (ip, expected) => {
    expect(isInternalAddress(ip)).toBe(expected);
  });
});

describe("web_fetch tool", () => {
  it("rejects malformed URLs with invalid_url", async () => {
    const tool = buildTool(makeStubBackend());
    const result = await tool.handler({ url: "not-a-url" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("invalid_url");
  });

  it("rejects file:// URLs with scheme_not_allowed", async () => {
    const tool = buildTool(makeStubBackend());
    const result = await tool.handler({ url: "file:///etc/passwd" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("scheme_not_allowed");
  });

  it("rejects javascript: URLs with scheme_not_allowed", async () => {
    const tool = buildTool(makeStubBackend());
    const result = await tool.handler({ url: "javascript:alert(1)" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("scheme_not_allowed");
  });

  it("blocks literal private IPs by default", async () => {
    const tool = buildTool(makeStubBackend());
    const result = await tool.handler({ url: "http://192.168.1.1/admin" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("internal_address_blocked");
  });

  it("blocks localhost by default", async () => {
    const tool = buildTool(makeStubBackend());
    const result = await tool.handler({ url: "http://localhost:8080/" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("internal_address_blocked");
  });

  it("blocks .local hostnames by default", async () => {
    const tool = buildTool(makeStubBackend());
    const result = await tool.handler({ url: "http://my-printer.local/" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("internal_address_blocked");
  });

  it("allows internal addresses only when operator AND caller both opt in", async () => {
    const tool = buildTool(makeStubBackend(), makeConfig({ allowInternal: true }));
    const blocked = await tool.handler({ url: "http://192.168.1.1/" }, ctx);
    expect(blocked.success).toBe(false);
    expect(blocked.error?.code).toBe("internal_address_blocked");

    const allowed = await tool.handler({ url: "http://192.168.1.1/", allow_internal: true }, ctx);
    expect(allowed.success).toBe(true);
  });

  it("passes input overrides through to the normalized request", async () => {
    let seen: NormalizedWebFetchRequest | undefined;
    const backend = makeStubBackend({
      async fetch(req) {
        seen = req;
        return {
          ok: true,
          result: {
            final_url: req.url,
            status: 200,
            content_type: "text/plain",
            content: "",
            bytes_fetched: 0,
            truncated: false,
          },
        };
      },
    });
    const tool = buildTool(backend);

    await tool.handler(
      {
        url: "http://example.com/",
        max_bytes: 12345,
        timeout_seconds: 7,
      },
      ctx,
    );

    expect(seen?.maxBytes).toBe(12345);
    expect(seen?.timeoutMs).toBe(7000);
    expect(seen?.userAgent).toBe(WEB_FETCH_DEFAULTS.userAgent);
  });

  it("wraps backend success into WebFetchOutput with provider + fetched_at", async () => {
    const tool = buildTool(makeStubBackend());
    const result = await tool.handler({ url: "http://example.com/x" }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.url).toBe("http://example.com/x");
    expect(result.content.provider).toBe("stub");
    expect(result.content.status).toBe(200);
    expect(result.content.bytes_fetched).toBe(42);
    expect(result.content.fetched_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.content.fetched_local).toMatch(
      /^[A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/,
    );
    expect(result.side_effects?.[0]?.kind).toBe("web_fetch");
  });

  it("blocks fetches disallowed by robots.txt", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/robots.txt")) {
        return new Response("User-agent: *\nDisallow: /private\n", { status: 200 });
      }
      return new Response("", { status: 404 });
    });
    const robotsCache = new RobotsCache({ fetcher: fetcher as unknown as typeof fetch });
    const tool = buildTool(makeStubBackend(), makeConfig(), robotsCache);
    const result = await tool.handler({ url: "http://example.com/private/foo" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("robots_blocked");
  });

  it("skips the robots.txt check when the caller sets respect_robots_txt=false", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/robots.txt")) {
        return new Response("User-agent: *\nDisallow: /\n", { status: 200 });
      }
      return new Response("", { status: 404 });
    });
    const robotsCache = new RobotsCache({ fetcher: fetcher as unknown as typeof fetch });
    const tool = buildTool(makeStubBackend(), makeConfig(), robotsCache);
    const result = await tool.handler(
      { url: "http://example.com/x", respect_robots_txt: false },
      ctx,
    );
    expect(result.success).toBe(true);
    // robots.txt should not have been fetched at all in the opt-out case.
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("propagates backend failures into ToolResult error codes", async () => {
    const backend = makeStubBackend({
      async fetch() {
        return {
          ok: false,
          error: {
            code: "http_error",
            message: "HTTP 500 from example.com",
            status: 500,
            provider: "stub",
          },
        };
      },
    });
    const tool = buildTool(backend);
    const result = await tool.handler({ url: "http://example.com/" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("http_error");
  });
});

// ── End-to-end: tool wired to native-readability over a local fixture ──

describe("web_fetch tool with native-readability over HTTP fixture", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    await new Promise<void>((resolveReady) => {
      server = createServer((req, res) => {
        if (req.url === "/page") {
          res.statusCode = 200;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(
            `<!DOCTYPE html><html><head><title>Fixture Page</title></head><body>` +
              `<article><h1>Fixture Page</h1>` +
              `<p>This is a simple fixture article with enough text to give Readability something to chew on, about hosting and wordpress and all manner of accessible technical content for our operator.</p>` +
              `<p>Second paragraph keeps the signal density up so the extractor picks main content rather than the boilerplate it might find on a real page.</p>` +
              `</article></body></html>`,
          );
          return;
        }
        res.statusCode = 404;
        res.end("nope");
      });
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as AddressInfo;
        base = `http://127.0.0.1:${port}`;
        resolveReady();
      });
    });
  });

  afterAll(() => server.close());

  it("fetches and extracts markdown end-to-end when internal fetches are allowed", async () => {
    const { nativeReadabilityBackend } =
      await import("../src/tools/web-fetch/backends/native-readability.js");
    const tool = buildTool(nativeReadabilityBackend, makeConfig({ allowInternal: true }));
    const result = await tool.handler({ url: `${base}/page`, allow_internal: true }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.title).toBe("Fixture Page");
    expect(result.content.content).toMatch(/fixture article/i);
    expect(result.content.provider).toBe("native-readability");
  });
});
