import { describe, it, expect } from "vitest";
import { estimateRequestTokens, checkRequestFitsContext } from "../src/providers/request-size.js";
import type { CanonicalRequest } from "../src/providers/types.js";

function makeRequest(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    target: { provider: "cortex", model: "qwen2:1.5b" },
    system: [],
    messages: [],
    tools: [],
    maxTokens: 512,
    ...overrides,
  };
}

describe("estimateRequestTokens", () => {
  it("returns zero for an empty request", () => {
    const e = estimateRequestTokens(makeRequest());
    expect(e).toEqual({ total: 0, system: 0, messages: 0, tools: 0 });
  });

  it("sums system block text chars ÷ 4", () => {
    const r = makeRequest({
      system: [{ text: "a".repeat(400) }, { text: "b".repeat(400) }],
    });
    const e = estimateRequestTokens(r);
    // 800 chars / 4 = 200 tokens.
    expect(e.system).toBe(200);
    expect(e.total).toBe(200);
  });

  it("sums string-content user/assistant messages", () => {
    const r = makeRequest({
      messages: [
        { role: "user", content: "x".repeat(100) },
        { role: "assistant", content: "y".repeat(100) },
      ],
    });
    const e = estimateRequestTokens(r);
    expect(e.messages).toBe(50);
  });

  it("sums content-block messages — text, tool_use, tool_result", () => {
    const r = makeRequest({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "hi" },
            { type: "tool_use", id: "1", name: "calculate", input: { expression: "2+2" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "1", content: "4" }],
        },
      ],
    });
    const e = estimateRequestTokens(r);
    // "hi" (2) + "calculate" (9) + '{"expression":"2+2"}' (20) + "4" (1) = 32
    // 32 / 4 = 8 tokens
    expect(e.messages).toBe(8);
  });

  it("sizes an image-bearing tool_result by its text and placeholder, not the base64 bytes", () => {
    const r = makeRequest({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "1",
              content: [
                { type: "text", text: "meta" },
                { type: "image", media_type: "image/png", data: "A".repeat(40_000) },
              ],
            },
          ],
        },
      ],
    });
    const e = estimateRequestTokens(r);
    // "meta\n[image: image/png, 29 KB]" is ~30 chars, not 40k.
    expect(e.messages).toBeGreaterThan(0);
    expect(e.messages).toBeLessThan(20);
  });

  it("sums tool name + description + input_schema", () => {
    const r = makeRequest({
      tools: [
        {
          name: "x".repeat(10),
          description: "y".repeat(90),
          input_schema: {},
        },
      ],
    });
    const e = estimateRequestTokens(r);
    // 10 + 90 + "{}" (2) = 102; 102 / 4 = 26 (ceil)
    expect(e.tools).toBe(26);
  });

  it("adds system + messages + tools into total", () => {
    const r = makeRequest({
      system: [{ text: "a".repeat(40) }],
      messages: [{ role: "user", content: "b".repeat(40) }],
      tools: [{ name: "t", description: "d".repeat(40), input_schema: {} }],
    });
    const e = estimateRequestTokens(r);
    expect(e.total).toBe(e.system + e.messages + e.tools);
  });
});

describe("checkRequestFitsContext", () => {
  it("returns undefined when the budget is unknown", () => {
    const r = makeRequest({
      system: [{ text: "a".repeat(100_000) }],
    });
    expect(checkRequestFitsContext(r, undefined)).toBeUndefined();
  });

  it("returns undefined when the request fits", () => {
    const r = makeRequest({
      system: [{ text: "a".repeat(400) }], // 100 tokens
    });
    expect(checkRequestFitsContext(r, 4096)).toBeUndefined();
  });

  it("returns a human-readable message when the request exceeds the budget", () => {
    const r = makeRequest({
      system: [{ text: "a".repeat(20_000) }], // 5000 tokens
    });
    const msg = checkRequestFitsContext(r, 4096);
    expect(msg).toBeDefined();
    expect(msg!).toContain("cortex/qwen2:1.5b");
    expect(msg!).toContain("4096-token");
    expect(msg!).toContain("5000");
    // Breakdown present so the operator can see where the bulk is.
    expect(msg!).toMatch(/system \d+/);
    expect(msg!).toMatch(/messages \d+/);
    expect(msg!).toMatch(/tools \d+/);
  });

  it("includes actionable suggestions in the error message", () => {
    const r = makeRequest({
      system: [{ text: "a".repeat(20_000) }],
    });
    const msg = checkRequestFitsContext(r, 4096);
    expect(msg!).toContain("reroute");
    expect(msg!).toContain("trim");
    expect(msg!).toContain("context_tokens");
  });

  it("triggers exactly when total crosses the budget", () => {
    // Craft a request whose total equals the budget → no issue.
    const budget = 100;
    const r = makeRequest({
      system: [{ text: "a".repeat(budget * 4) }], // exactly budget tokens
    });
    expect(checkRequestFitsContext(r, budget)).toBeUndefined();

    // One char over → total = budget + 1 (after ceil) → should fail.
    const rOver = makeRequest({
      system: [{ text: "a".repeat(budget * 4 + 1) }],
    });
    expect(checkRequestFitsContext(rOver, budget)).toBeDefined();
  });
});
