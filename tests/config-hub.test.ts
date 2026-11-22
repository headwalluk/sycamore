import { describe, it, expect } from "vitest";

import { parseTomlConfig } from "../src/config/toml.js";

describe("[hub] and [components] config (M54)", () => {
  it("parses a hub url, a token secret name and cache_keep", () => {
    const result = parseTomlConfig(`
[hub]
url = "http://erp0.local:4020"
token_secret = "hub_token"

[components]
cache_keep = 5
`);
    expect(result.hub).toEqual({ url: "http://erp0.local:4020", token_secret: "hub_token" });
    expect(result.components).toEqual({ cache_keep: 5 });
  });

  it("leaves both empty when the sections are missing", () => {
    const result = parseTomlConfig("");
    expect(result.hub).toEqual({});
    expect(result.components).toEqual({});
  });

  it("refuses a hub url that isn't an http(s) address", () => {
    expect(() => parseTomlConfig(`[hub]\nurl = "erp0.local:4020"`)).toThrow(/\[hub\] url/);
  });

  it("refuses an empty token_secret", () => {
    expect(() => parseTomlConfig(`[hub]\ntoken_secret = ""`)).toThrow(/token_secret/);
  });

  it("refuses a cache_keep that isn't a positive integer", () => {
    expect(() => parseTomlConfig(`[components]\ncache_keep = 0`)).toThrow(/cache_keep/);
  });
});

describe("the components housekeeping target", () => {
  it("is accepted in [housekeeping] targets", () => {
    const result = parseTomlConfig(`[housekeeping]\ntargets = ["bios", "components"]`);
    expect(result.housekeeping.targets).toEqual(["bios", "components"]);
  });
});
