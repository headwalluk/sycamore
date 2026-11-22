import { describe, it, expect, vi } from "vitest";
import { RobotsCache } from "../src/tools/web-fetch/robots.js";

function mockFetch(responses: Record<string, { status: number; body: string }>) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    const match = responses[url];
    if (!match) {
      return new Response("not found", { status: 404 });
    }
    return new Response(match.body, { status: match.status });
  });
}

describe("RobotsCache", () => {
  it("allows paths when the origin serves no robots.txt (404)", async () => {
    const cache = new RobotsCache({ fetcher: mockFetch({}) as unknown as typeof fetch });
    const decision = await cache.isAllowed("https://example.com/any/path", "Sycamore/x");
    expect(decision.allowed).toBe(true);
  });

  it("blocks disallowed paths", async () => {
    const robots = "User-agent: *\nDisallow: /private/\n";
    const cache = new RobotsCache({
      fetcher: mockFetch({
        "https://example.com/robots.txt": { status: 200, body: robots },
      }) as unknown as typeof fetch,
    });
    const deny = await cache.isAllowed("https://example.com/private/thing", "Sycamore/x");
    expect(deny.allowed).toBe(false);
    expect(deny.reason).toMatch(/disallows/);

    const allow = await cache.isAllowed("https://example.com/public", "Sycamore/x");
    expect(allow.allowed).toBe(true);
  });

  it("respects user-agent-specific rules", async () => {
    const robots = "User-agent: Sycamore\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\n";
    const cache = new RobotsCache({
      fetcher: mockFetch({
        "https://example.com/robots.txt": { status: 200, body: robots },
      }) as unknown as typeof fetch,
    });
    const sycDecision = await cache.isAllowed("https://example.com/anything", "Sycamore");
    expect(sycDecision.allowed).toBe(false);

    const otherDecision = await cache.isAllowed("https://example.com/anything", "Other/1.0");
    expect(otherDecision.allowed).toBe(true);
  });

  it("caches the fetched rules per origin", async () => {
    const fetcher = mockFetch({
      "https://example.com/robots.txt": { status: 200, body: "User-agent: *\nDisallow:\n" },
    });
    const cache = new RobotsCache({ fetcher: fetcher as unknown as typeof fetch });
    await cache.isAllowed("https://example.com/a", "Sycamore");
    await cache.isAllowed("https://example.com/b", "Sycamore");
    await cache.isAllowed("https://example.com/c", "Sycamore");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("treats 5xx errors as 'no rules' (allowed)", async () => {
    const fetcher = vi.fn(async () => new Response("oops", { status: 503 }));
    const cache = new RobotsCache({ fetcher: fetcher as unknown as typeof fetch });
    const decision = await cache.isAllowed("https://example.com/x", "Sycamore");
    expect(decision.allowed).toBe(true);
  });

  it("treats fetch exceptions as 'no rules' (allowed)", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const cache = new RobotsCache({ fetcher: fetcher as unknown as typeof fetch });
    const decision = await cache.isAllowed("https://example.com/x", "Sycamore");
    expect(decision.allowed).toBe(true);
  });

  it("invalidate(origin) re-fetches on next call", async () => {
    const fetcher = mockFetch({
      "https://example.com/robots.txt": { status: 200, body: "User-agent: *\nDisallow:\n" },
    });
    const cache = new RobotsCache({ fetcher: fetcher as unknown as typeof fetch });
    await cache.isAllowed("https://example.com/a", "Sycamore");
    cache.invalidate("https://example.com");
    await cache.isAllowed("https://example.com/a", "Sycamore");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
