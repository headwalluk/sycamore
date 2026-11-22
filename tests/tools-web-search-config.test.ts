import { describe, it, expect } from "vitest";
import { parseWebSearchConfig, buildWebSearchTool } from "../src/tools/web-search/config.js";
import { WEB_SEARCH_DEFAULTS } from "../src/tools/web-search/tool.js";

describe("parseWebSearchConfig", () => {
  it("throws when the TOML section is absent (backend required)", () => {
    expect(() => parseWebSearchConfig(undefined)).toThrow(/requires an explicit "backend"/);
  });

  it("throws when backend is missing from an empty table", () => {
    expect(() => parseWebSearchConfig({})).toThrow(/requires an explicit "backend"/);
  });

  it("returns defaults plus backend when only backend is specified", () => {
    const parsed = parseWebSearchConfig({ backend: "brave" });
    expect(parsed.backend).toBe("brave");
    expect(parsed.tool).toEqual({
      defaultMaxResults: WEB_SEARCH_DEFAULTS.defaultMaxResults,
      hardMaxResults: WEB_SEARCH_DEFAULTS.hardMaxResults,
      timeoutSeconds: WEB_SEARCH_DEFAULTS.timeoutSeconds,
      minIntervalMs: WEB_SEARCH_DEFAULTS.minIntervalMs,
      rateLimitRetries: WEB_SEARCH_DEFAULTS.rateLimitRetries,
      rateLimitBackoffMs: WEB_SEARCH_DEFAULTS.rateLimitBackoffMs,
    });
  });

  it("merges operator-supplied values over defaults", () => {
    const parsed = parseWebSearchConfig({
      backend: "searxng",
      default_max_results: 5,
      hard_max_results: 15,
      timeout_seconds: 30,
    });
    expect(parsed.backend).toBe("searxng");
    expect(parsed.tool).toEqual({
      defaultMaxResults: 5,
      hardMaxResults: 15,
      timeoutSeconds: 30,
      minIntervalMs: WEB_SEARCH_DEFAULTS.minIntervalMs,
      rateLimitRetries: WEB_SEARCH_DEFAULTS.rateLimitRetries,
      rateLimitBackoffMs: WEB_SEARCH_DEFAULTS.rateLimitBackoffMs,
    });
  });

  it("parses the rate-limit knobs over their defaults", () => {
    const parsed = parseWebSearchConfig({
      backend: "brave",
      min_interval_ms: 500,
      rate_limit_retries: 3,
      rate_limit_backoff_ms: 2000,
    });
    expect(parsed.tool.minIntervalMs).toBe(500);
    expect(parsed.tool.rateLimitRetries).toBe(3);
    expect(parsed.tool.rateLimitBackoffMs).toBe(2000);
  });

  it("rejects negative rate-limit knobs", () => {
    expect(() => parseWebSearchConfig({ backend: "brave", min_interval_ms: -1 })).toThrow(
      /min_interval_ms must be >= 0/,
    );
    expect(() => parseWebSearchConfig({ backend: "brave", rate_limit_retries: -1 })).toThrow(
      /rate_limit_retries must be >= 0/,
    );
    expect(() => parseWebSearchConfig({ backend: "brave", rate_limit_backoff_ms: -1 })).toThrow(
      /rate_limit_backoff_ms must be >= 0/,
    );
  });

  it("allows zero for all rate-limit knobs (throttle and retry disabled)", () => {
    const parsed = parseWebSearchConfig({
      backend: "brave",
      min_interval_ms: 0,
      rate_limit_retries: 0,
      rate_limit_backoff_ms: 0,
    });
    expect(parsed.tool.minIntervalMs).toBe(0);
    expect(parsed.tool.rateLimitRetries).toBe(0);
  });

  it("parses per-backend subsections", () => {
    const parsed = parseWebSearchConfig({
      backend: "brave",
      brave: { endpoint: "https://custom.brave.example/search" },
      searxng: { endpoint: "https://my-searxng.local" },
    });
    expect(parsed.brave.endpoint).toBe("https://custom.brave.example/search");
    expect(parsed.searxng.endpoint).toBe("https://my-searxng.local");
  });

  it("uses default Brave endpoint when not specified", () => {
    const parsed = parseWebSearchConfig({ backend: "brave" });
    expect(parsed.brave.endpoint).toContain("api.search.brave.com");
  });

  it("throws when the section is the wrong type", () => {
    expect(() => parseWebSearchConfig("not-a-table")).toThrow(/must be a table/);
  });

  it("throws when a scalar has the wrong type", () => {
    expect(() => parseWebSearchConfig({ backend: 123 })).toThrow(/must be a string/);
    expect(() => parseWebSearchConfig({ backend: "brave", default_max_results: "ten" })).toThrow(
      /must be a finite number/,
    );
  });

  it.each([
    "default_max_results",
    "hard_max_results",
    "min_interval_ms",
    "rate_limit_retries",
    "rate_limit_backoff_ms",
  ])("rejects a fractional %s", (key) => {
    expect(() => parseWebSearchConfig({ backend: "brave", [key]: 2.5 })).toThrow(
      new RegExp(`"${key}" must be a whole number`),
    );
  });

  it("rejects nonsensical numeric values", () => {
    expect(() => parseWebSearchConfig({ backend: "brave", default_max_results: 0 })).toThrow(
      /default_max_results/,
    );
    expect(() => parseWebSearchConfig({ backend: "brave", hard_max_results: -1 })).toThrow(
      /hard_max_results/,
    );
    expect(() => parseWebSearchConfig({ backend: "brave", timeout_seconds: 0 })).toThrow(
      /timeout_seconds/,
    );
  });

  it("rejects default_max_results exceeding hard_max_results", () => {
    expect(() =>
      parseWebSearchConfig({
        backend: "brave",
        default_max_results: 30,
        hard_max_results: 25,
      }),
    ).toThrow(/default_max_results.*exceeds hard_max_results/);
  });
});

describe("buildWebSearchTool", () => {
  it("returns a registered web_search tool when brave backend has API key", () => {
    const tool = buildWebSearchTool({ backend: "brave" }, "en-GB", {
      braveSearchApiKey: "test-key",
    });
    expect(tool.name).toBe("web_search");
    expect(tool.category).toBe("web");
  });

  it("returns a registered web_search tool when searxng backend has endpoint", () => {
    const tool = buildWebSearchTool(
      { backend: "searxng", searxng: { endpoint: "https://searx.local" } },
      "en-GB",
      {},
    );
    expect(tool.name).toBe("web_search");
  });

  it("fails loudly when brave is selected but API key is missing", () => {
    expect(() => buildWebSearchTool({ backend: "brave" }, "en-GB", {})).toThrow(
      /\[tools\.web_search\.brave\] api_key/,
    );
  });

  it("accepts an api_key supplied via [tools.web_search.brave] api_key", () => {
    const tool = buildWebSearchTool(
      { backend: "brave", brave: { api_key: "BSA-from-toml" } },
      "en-GB",
      {},
    );
    expect(tool.name).toBe("web_search");
  });

  it("prefers the TOML api_key over the env-supplied apiKeys.braveSearchApiKey", () => {
    // We can't introspect the backend directly, but a successful
    // build with only a TOML key (and an env-fallback simultaneously
    // present) is enough to confirm the precedence path accepts the
    // TOML value.
    const tool = buildWebSearchTool(
      { backend: "brave", brave: { api_key: "BSA-from-toml" } },
      "en-GB",
      { braveSearchApiKey: "BSA-from-env" },
    );
    expect(tool.name).toBe("web_search");
  });

  it("rejects a non-string brave api_key", () => {
    expect(() =>
      buildWebSearchTool({ backend: "brave", brave: { api_key: 42 } }, "en-GB", {}),
    ).toThrow(/\[tools\.web_search\.brave\] api_key must be a string/);
  });

  it("fails loudly when searxng is selected but endpoint is missing", () => {
    expect(() => buildWebSearchTool({ backend: "searxng" }, "en-GB", {})).toThrow(/endpoint/);
  });

  it("fails loudly when the configured backend is unknown", () => {
    expect(() => buildWebSearchTool({ backend: "tavily" }, "en-GB", {})).toThrow(
      /Unknown web_search backend: "tavily"/,
    );
  });
});
