import { describe, it, expect } from "vitest";
import {
  buildWebFetchTool,
  DEFAULT_WEB_FETCH_BACKEND,
  parseWebFetchConfig,
} from "../src/tools/web-fetch/config.js";
import { WEB_FETCH_DEFAULTS } from "../src/tools/web-fetch/tool.js";

describe("parseWebFetchConfig", () => {
  it("returns defaults when the TOML section is absent", () => {
    const parsed = parseWebFetchConfig(undefined);
    expect(parsed.backend).toBe(DEFAULT_WEB_FETCH_BACKEND);
    const { defaultLocale: unused, ...expected } = WEB_FETCH_DEFAULTS;
    expect(parsed.tool).toEqual(expected);
  });

  it("returns defaults when the TOML section is an empty table", () => {
    const parsed = parseWebFetchConfig({});
    expect(parsed.backend).toBe(DEFAULT_WEB_FETCH_BACKEND);
    const { defaultLocale: unused, ...expected } = WEB_FETCH_DEFAULTS;
    expect(parsed.tool).toEqual(expected);
  });

  it("merges operator-supplied values over defaults", () => {
    const parsed = parseWebFetchConfig({
      backend: "jina",
      max_response_bytes: 1_000_000,
      max_redirects: 2,
      timeout_seconds: 10,
      user_agent: "MyAgent/1.0",
      respect_robots_txt: false,
      allow_internal: true,
    });
    expect(parsed.backend).toBe("jina");
    expect(parsed.tool).toEqual({
      maxResponseBytes: 1_000_000,
      maxRedirects: 2,
      timeoutSeconds: 10,
      userAgent: "MyAgent/1.0",
      respectRobotsTxt: false,
      allowInternal: true,
    });
  });

  it("throws when the section is the wrong type", () => {
    expect(() => parseWebFetchConfig("not-a-table")).toThrow(/must be a table/);
  });

  it("throws when a scalar has the wrong type", () => {
    expect(() => parseWebFetchConfig({ backend: 123 })).toThrow(/must be a string/);
    expect(() => parseWebFetchConfig({ max_response_bytes: "5mb" })).toThrow(
      /must be a finite number/,
    );
    expect(() => parseWebFetchConfig({ respect_robots_txt: "yes" })).toThrow(/must be a boolean/);
  });

  it("rejects a fractional byte count or redirect cap", () => {
    expect(() => parseWebFetchConfig({ max_response_bytes: 2.5 })).toThrow(
      /"max_response_bytes" must be a whole number/,
    );
    expect(() => parseWebFetchConfig({ max_redirects: 1.5 })).toThrow(
      /"max_redirects" must be a whole number/,
    );
    // A timeout can be fractional.
    expect(parseWebFetchConfig({ timeout_seconds: 2.5 }).tool.timeoutSeconds).toBe(2.5);
  });

  it("rejects nonsensical numeric values", () => {
    expect(() => parseWebFetchConfig({ max_response_bytes: 0 })).toThrow(/max_response_bytes/);
    expect(() => parseWebFetchConfig({ max_redirects: -1 })).toThrow(/max_redirects/);
    expect(() => parseWebFetchConfig({ timeout_seconds: 0 })).toThrow(/timeout_seconds/);
  });
});

describe("buildWebFetchTool", () => {
  it("returns a registered web_fetch tool with defaults", () => {
    const tool = buildWebFetchTool(undefined, "en-GB");
    expect(tool.name).toBe("web_fetch");
    expect(tool.category).toBe("web");
  });

  it("fails loudly when the configured backend is unknown", () => {
    expect(() => buildWebFetchTool({ backend: "firecrawl" }, "en-GB")).toThrow(
      /Unknown web_fetch backend: "firecrawl"/,
    );
  });
});
