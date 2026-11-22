import { describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { tomlBasicString, tomlScalar, tomlSection } from "../src/cli/onboard/toml.js";

/** Assert that a value survives `tomlBasicString` → TOML parse unchanged. */
function roundTrips(value: string): void {
  const parsed = parseToml(`x = ${tomlBasicString(value)}`) as { x: string };
  expect(parsed.x).toBe(value);
}

describe("tomlBasicString", () => {
  it("quotes a plain string", () => {
    expect(tomlBasicString("hello")).toBe('"hello"');
  });

  it("round-trips a string containing a backslash", () => {
    roundTrips("a\\b");
  });

  it("round-trips a string containing double-quotes", () => {
    roundTrips('say "hi" to me');
  });

  it("round-trips a string containing a control character", () => {
    roundTrips("ab");
  });

  it("round-trips a string containing tabs and newlines", () => {
    roundTrips("a\tb\nc");
  });

  it("round-trips a realistic API key with awkward characters", () => {
    roundTrips('sk-ant-api03-Abc_123-XYZ/with\\weird"chars');
  });
});

describe("tomlScalar", () => {
  it("renders booleans and numbers without quotes", () => {
    expect(tomlScalar(true)).toBe("true");
    expect(tomlScalar(false)).toBe("false");
    expect(tomlScalar(42)).toBe("42");
  });

  it("quotes strings", () => {
    expect(tomlScalar("x")).toBe('"x"');
  });
});

describe("tomlSection", () => {
  it("builds a provider section that parses back to the same key", () => {
    const section = tomlSection("providers.anthropic", [["api_key", "sk-ant-secret"]]);
    const parsed = parseToml(section) as { providers: { anthropic: { api_key: string } } };
    expect(parsed.providers.anthropic.api_key).toBe("sk-ant-secret");
  });

  it("renders a string array as a multi-line TOML array that parses", () => {
    const section = tomlSection("tools", [["enabled", ["calculate", "date_time"]]]);
    expect(section).toContain("enabled = [");
    const parsed = parseToml(section) as { tools: { enabled: string[] } };
    expect(parsed.tools.enabled).toEqual(["calculate", "date_time"]);
  });
});
