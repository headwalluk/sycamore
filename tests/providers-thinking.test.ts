import { describe, it, expect } from "vitest";
import { minimalReasoningForOpenRouter, minimalThinkingParams } from "../src/providers/thinking.js";

describe("minimalThinkingParams", () => {
  it("disables thinking on Sonnet 5, which thinks by default", () => {
    expect(minimalThinkingParams("claude-sonnet-5")).toEqual({ thinking: { type: "disabled" } });
  });

  it("uses between_tools on Sonnet 5.5, where disabling thinking is a 400", () => {
    // `sonnet-5-5` also contains `sonnet-5`, so the between_tools list must win.
    expect(minimalThinkingParams("claude-sonnet-5-5")).toEqual({
      thinking: { type: "between_tools" },
    });
  });

  it("disables thinking on Opus 5", () => {
    expect(minimalThinkingParams("claude-opus-5")).toEqual({ thinking: { type: "disabled" } });
  });

  it("disables thinking on Haiku 5.5, which thinks by default", () => {
    expect(minimalThinkingParams("claude-haiku-5-5")).toEqual({ thinking: { type: "disabled" } });
  });

  it("uses low effort on Opus 5.5, where disabling thinking is a 400", () => {
    // `opus-5-5` also contains `opus-5`, so the always-on list must win.
    expect(minimalThinkingParams("claude-opus-5-5")).toEqual({
      output_config: { effort: "low" },
    });
  });

  it("uses low effort on Fable 5 and 5.1, whose thinking is always on", () => {
    expect(minimalThinkingParams("claude-fable-5")).toEqual({ output_config: { effort: "low" } });
    expect(minimalThinkingParams("claude-fable-5-1")).toEqual({
      output_config: { effort: "low" },
    });
  });

  it("sends nothing for Haiku 4.5, which only thinks when asked", () => {
    expect(minimalThinkingParams("claude-haiku-4-5-20251001")).toEqual({});
  });

  it("sends nothing for the 4.x models despite a trailing -5", () => {
    expect(minimalThinkingParams("claude-sonnet-4-5-20250929")).toEqual({});
    expect(minimalThinkingParams("claude-opus-4-5-20251101")).toEqual({});
    expect(minimalThinkingParams("claude-sonnet-4-6")).toEqual({});
    expect(minimalThinkingParams("claude-opus-4-8")).toEqual({});
  });

  it("matches case-insensitively", () => {
    expect(minimalThinkingParams("Claude-Sonnet-5")).toEqual({ thinking: { type: "disabled" } });
  });
});

describe("minimalReasoningForOpenRouter", () => {
  it("asks a non-Claude reasoning model for low effort", () => {
    expect(minimalReasoningForOpenRouter("google/gemini-3.8-flash")).toEqual({
      reasoning: { effort: "low" },
    });
  });

  it("leaves Claude routed through OpenRouter alone", () => {
    expect(minimalReasoningForOpenRouter("anthropic/claude-haiku-4.5")).toEqual({});
    expect(minimalReasoningForOpenRouter("Anthropic/claude-sonnet-5")).toEqual({});
  });
});
