import { describe, it, expect } from "vitest";
import {
  resolveAlias,
  buildAliasMap,
  DEFAULT_ALIASES,
  type AliasMap,
} from "../src/providers/aliases.js";

describe("resolveAlias", () => {
  const aliases: AliasMap = {
    default: "chat",
    chat: "anthropic/claude-sonnet-4-6",
    fast: "anthropic/claude-haiku-4-5",
    research: "anthropic/claude-sonnet-4-6",
    cheap: "fast",
    "double-indirect": "cheap",
  };

  it("resolves a direct alias to a provider/model target", () => {
    const result = resolveAlias("chat", aliases);
    expect(result.target).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6" });
    expect(result.params).toEqual({});
  });

  it("resolves a single level of indirection", () => {
    const result = resolveAlias("default", aliases);
    expect(result.target).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6" });
  });

  it("resolves multiple levels of indirection", () => {
    const result = resolveAlias("double-indirect", aliases);
    expect(result.target).toEqual({ provider: "anthropic", model: "claude-haiku-4-5" });
  });

  it("throws on unknown alias name", () => {
    expect(() => resolveAlias("nonexistent", aliases)).toThrow(
      'Unknown model alias: "nonexistent"',
    );
  });

  it("includes the original alias in error for indirection failures", () => {
    const broken: AliasMap = { a: "b" };
    expect(() => resolveAlias("a", broken)).toThrow('reached via "a"');
  });

  it("detects cycles", () => {
    const cyclic: AliasMap = { a: "b", b: "c", c: "a" };
    expect(() => resolveAlias("a", cyclic)).toThrow("Alias cycle detected");
  });

  it("detects self-referencing alias", () => {
    const selfRef: AliasMap = { a: "a" };
    expect(() => resolveAlias("a", selfRef)).toThrow("Alias cycle detected");
  });

  it("handles provider/model targets with nested paths", () => {
    const nested: AliasMap = {
      gemini: "openrouter/google/gemini-2.5-flash",
    };
    const result = resolveAlias("gemini", nested);
    expect(result.target).toEqual({ provider: "openrouter", model: "google/gemini-2.5-flash" });
  });
});

describe("resolveAlias with model parameters", () => {
  it("returns parameters from a table-style alias", () => {
    const aliases: AliasMap = {
      chat: { model: "anthropic/claude-sonnet-4-6", temperature: 0.4 },
    };
    const result = resolveAlias("chat", aliases);
    expect(result.target).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6" });
    expect(result.params).toEqual({ temperature: 0.4 });
  });

  it("returns multiple parameters", () => {
    const aliases: AliasMap = {
      precise: { model: "anthropic/claude-sonnet-4-6", temperature: 0.1, topP: 0.9 },
    };
    const result = resolveAlias("precise", aliases);
    expect(result.params).toEqual({ temperature: 0.1, topP: 0.9 });
  });

  it("merges parameters through indirection — inner overrides outer", () => {
    const aliases: AliasMap = {
      default: { model: "chat", temperature: 0.8 },
      chat: { model: "anthropic/claude-sonnet-4-6", temperature: 0.4 },
    };
    // "default" has temperature 0.8, but "chat" overrides it to 0.4.
    const result = resolveAlias("default", aliases);
    expect(result.target).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6" });
    expect(result.params.temperature).toBe(0.4);
  });

  it("preserves outer parameters not overridden by inner", () => {
    const aliases: AliasMap = {
      default: { model: "chat", topP: 0.95 },
      chat: { model: "anthropic/claude-sonnet-4-6", temperature: 0.4 },
    };
    const result = resolveAlias("default", aliases);
    expect(result.params).toEqual({ topP: 0.95, temperature: 0.4 });
  });

  it("returns empty params when no parameters configured", () => {
    const aliases: AliasMap = {
      chat: "anthropic/claude-sonnet-4-6",
    };
    const result = resolveAlias("chat", aliases);
    expect(result.params).toEqual({});
  });

  it("handles string alias pointing to table alias", () => {
    const aliases: AliasMap = {
      default: "chat",
      chat: { model: "anthropic/claude-sonnet-4-6", temperature: 0.4 },
    };
    const result = resolveAlias("default", aliases);
    expect(result.target).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6" });
    expect(result.params).toEqual({ temperature: 0.4 });
  });

  it("supports maxTokens parameter", () => {
    const aliases: AliasMap = {
      short: { model: "anthropic/claude-haiku-4-5", maxTokens: 512 },
    };
    const result = resolveAlias("short", aliases);
    expect(result.params).toEqual({ maxTokens: 512 });
  });
});

describe("buildAliasMap", () => {
  it("returns defaults when no TOML aliases provided", () => {
    const map = buildAliasMap(undefined);
    expect(map).toEqual(DEFAULT_ALIASES);
  });

  it("returns defaults when TOML aliases is empty", () => {
    const map = buildAliasMap({});
    expect(map).toEqual(DEFAULT_ALIASES);
  });

  it("replaces defaults entirely when TOML provides aliases", () => {
    const custom: AliasMap = { default: "openrouter/google/gemini-2.5-flash" };
    const map = buildAliasMap(custom);
    expect(map).toEqual(custom);
    expect(map).not.toHaveProperty("chat");
  });
});

describe("DEFAULT_ALIASES", () => {
  it("all default aliases resolve without error", () => {
    for (const alias of Object.keys(DEFAULT_ALIASES)) {
      expect(() => resolveAlias(alias, DEFAULT_ALIASES)).not.toThrow();
    }
  });

  it("has a default alias", () => {
    expect(DEFAULT_ALIASES).toHaveProperty("default");
  });
});
