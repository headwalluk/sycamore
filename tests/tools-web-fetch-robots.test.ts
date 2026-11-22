import { describe, it, expect, vi } from "vitest";
import { RobotsCache, type RobotsFetcher } from "../src/tools/web-fetch/robots.js";

function mockFetch(responses: Record<string, { status: number; body: string }>) {
  return vi.fn<RobotsFetcher>(async (robotsUrl) => {
    const match = responses[robotsUrl];
    if (!match) {
      return { status: 404, text: "not found" };
    }
    return { status: match.status, text: match.body };
  });
}

describe("RobotsCache", () => {
  it("allows paths when the origin serves no robots.txt (404)", async () => {
    const cache = new RobotsCache({ fetcher: mockFetch({}) });
    const decision = await cache.isAllowed("https://example.com/any/path", "Sycamore/x");
    expect(decision.allowed).toBe(true);
  });

  it("blocks disallowed paths", async () => {
    const robots = "User-agent: *\nDisallow: /private/\n";
    const cache = new RobotsCache({
      fetcher: mockFetch({
        "https://example.com/robots.txt": { status: 200, body: robots },
      }),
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
      }),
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
    const cache = new RobotsCache({ fetcher: fetcher });
    await cache.isAllowed("https://example.com/a", "Sycamore");
    await cache.isAllowed("https://example.com/b", "Sycamore");
    await cache.isAllowed("https://example.com/c", "Sycamore");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("treats 5xx errors as 'no rules' (allowed)", async () => {
    const fetcher = vi.fn<RobotsFetcher>(async () => ({ status: 503, text: "oops" }));
    const cache = new RobotsCache({ fetcher: fetcher });
    const decision = await cache.isAllowed("https://example.com/x", "Sycamore");
    expect(decision.allowed).toBe(true);
  });

  it("treats fetch exceptions as 'no rules' (allowed)", async () => {
    const fetcher = vi.fn<RobotsFetcher>(async () => {
      throw new Error("ECONNREFUSED");
    });
    const cache = new RobotsCache({ fetcher: fetcher });
    const decision = await cache.isAllowed("https://example.com/x", "Sycamore");
    expect(decision.allowed).toBe(true);
  });

  it("invalidate(origin) re-fetches on next call", async () => {
    const fetcher = mockFetch({
      "https://example.com/robots.txt": { status: 200, body: "User-agent: *\nDisallow:\n" },
    });
    const cache = new RobotsCache({ fetcher: fetcher });
    await cache.isAllowed("https://example.com/a", "Sycamore");
    cache.invalidate("https://example.com");
    await cache.isAllowed("https://example.com/a", "Sycamore");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("passes the page's internal-address permission to the fetcher", async () => {
    const fetcher = mockFetch({});
    const cache = new RobotsCache({ fetcher });

    await cache.isAllowed("https://example.com/a", "Sycamore");
    await cache.isAllowed("http://192.168.1.10/a", "Sycamore", true);

    expect(fetcher.mock.calls[0]?.[1].allowInternal).toBe(false);
    expect(fetcher.mock.calls[1]?.[1].allowInternal).toBe(true);
  });

  it("caches rules separately for internal and public permission", async () => {
    const fetcher = mockFetch({
      "https://example.com/robots.txt": { status: 200, body: "User-agent: *\nDisallow:\n" },
    });
    const cache = new RobotsCache({ fetcher });

    await cache.isAllowed("https://example.com/a", "Sycamore", false);
    await cache.isAllowed("https://example.com/a", "Sycamore", true);
    cache.invalidate("https://example.com");
    await cache.isAllowed("https://example.com/a", "Sycamore", true);

    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
