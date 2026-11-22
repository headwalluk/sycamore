import { describe, it, expect } from "vitest";
import { lookupModelDefaults } from "../src/providers/model-defaults.js";

describe("lookupModelDefaults", () => {
  it("returns the qwen2.5 entry for a qwen2.5-instruct model (longest prefix wins over qwen2)", () => {
    const result = lookupModelDefaults("cortex/qwen2.5-instruct:1.5b");
    expect(result.contextTokens).toBe(32768);
    expect(result.modalities).toBe("text");
  });

  it("returns the qwen2 entry only when the id genuinely lacks the .5 suffix", () => {
    const result = lookupModelDefaults("cortex/qwen2:1.5b");
    expect(result.contextTokens).toBe(32768);
  });

  it("prefers qwen2.5-coder over plain qwen2.5 when the id contains '-coder'", () => {
    // Both entries resolve to 32768 today, but the test pins the
    // longest-prefix-match behaviour against a future divergence.
    const result = lookupModelDefaults("cortex/qwen2.5-coder:1.5b");
    expect(result.contextTokens).toBe(32768);
    expect(result.modalities).toBe("text");
  });

  it("strips the provider/ prefix before matching", () => {
    const result = lookupModelDefaults("anthropic/claude-sonnet-4-5");
    expect(result.contextTokens).toBe(1_000_000);
    expect(result.modalities).toBe("text+image");
  });

  it("returns an empty object when no prefix matches", () => {
    const result = lookupModelDefaults("mystery-corp/unknown-model:99b");
    expect(result).toEqual({});
  });

  it("picks claude-opus-4-6 over the broader claude- fallback", () => {
    const result = lookupModelDefaults("anthropic/claude-opus-4-6");
    expect(result.contextTokens).toBe(200_000);
    expect(result.modalities).toBe("text+image");
  });

  it("falls back to the claude- umbrella for an unknown Claude variant", () => {
    const result = lookupModelDefaults("anthropic/claude-something-future");
    expect(result.contextTokens).toBe(200_000);
    expect(result.modalities).toBe("text+image");
  });

  it("handles the deepseek R1 distill (real cortex model) via its exact prefix", () => {
    const result = lookupModelDefaults("cortex/deepseek_r1_distill_qwen:1.5b");
    expect(result.contextTokens).toBe(32768);
    expect(result.modalities).toBe("text");
  });

  it("matches the openrouter/google/gemini-2.5-flash form (provider + publisher prefix)", () => {
    // Ids from OpenRouter carry two slashes: "openrouter/google/gemini-2.5-flash".
    // The bare-id match after stripping "openrouter/" gives "google/gemini-2.5-flash"
    // which should still hit the google/gemini-2.5 entry.
    const result = lookupModelDefaults("openrouter/google/gemini-2.5-flash");
    expect(result.contextTokens).toBe(1_000_000);
    expect(result.modalities).toBe("text+image");
  });

  it("handles an id with no slash at all (unqualified model)", () => {
    const result = lookupModelDefaults("claude-haiku-4-5");
    expect(result.contextTokens).toBe(200_000);
  });
});
