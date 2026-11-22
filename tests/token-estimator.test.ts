import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { estimateTokens, estimateConversationTokens } from "../src/memory/token-estimator.js";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";

describe("estimateTokens", () => {
  it("estimates 1 token per 4 characters", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcdefgh")).toBe(2);
  });

  it("rounds up for partial tokens", () => {
    expect(estimateTokens("abc")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });

  it("returns 0 for empty string", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("handles a realistic message", () => {
    const msg = "Hello, how are you doing today? I wanted to ask about the project status.";
    // 74 chars ÷ 4 = 18.5 → 19
    expect(estimateTokens(msg)).toBe(19);
  });
});

describe("estimateConversationTokens", () => {
  let db: Knex;
  let principalId: string;
  let conversationId: string;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
    conversationId = await insertConversation(db, principalId);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("returns zero for an empty conversation", async () => {
    const result = await estimateConversationTokens(db, conversationId);
    expect(result.totalTokens).toBe(0);
    expect(result.turnCount).toBe(0);
    expect(result.perTurn).toEqual([]);
  });

  it("estimates tokens from trigger text and assistant blocks", async () => {
    await insertTurn(db, conversationId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "Hello world" }),
      completed_at: new Date().toISOString(),
    });

    // Update assistant_blocks with some text.
    await db("turns")
      .where("conversation_id", conversationId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "Hi there, how can I help?" }]),
      });

    const result = await estimateConversationTokens(db, conversationId);
    expect(result.turnCount).toBe(1);
    expect(result.totalTokens).toBeGreaterThan(0);
    // "Hello world" (11 chars → 3 tokens) + "Hi there, how can I help?" (25 chars → 7 tokens) = ~10
    expect(result.totalTokens).toBeGreaterThanOrEqual(8);
    expect(result.totalTokens).toBeLessThanOrEqual(12);
  });

  it("only counts completed turns", async () => {
    // Completed turn.
    await insertTurn(db, conversationId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "First message" }),
      completed_at: new Date().toISOString(),
    });

    // In-flight turn (completed_at = null).
    await insertTurn(db, conversationId, 2, {
      trigger: JSON.stringify({ kind: "human", text: "Second message still processing" }),
    });

    const result = await estimateConversationTokens(db, conversationId);
    expect(result.turnCount).toBe(1);
  });

  it("respects the afterSequence watermark", async () => {
    await insertTurn(db, conversationId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "Old message already consolidated" }),
      completed_at: new Date().toISOString(),
    });
    await insertTurn(db, conversationId, 2, {
      trigger: JSON.stringify({ kind: "human", text: "Recent message" }),
      completed_at: new Date().toISOString(),
    });

    // Only count turns after sequence 1.
    const result = await estimateConversationTokens(db, conversationId, 1);
    expect(result.turnCount).toBe(1);
    expect(result.perTurn[0].sequence).toBe(2);
  });

  it("includes tool result tokens in the estimate", async () => {
    await insertTurn(db, conversationId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "Run a command" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", conversationId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([
          { type: "tool_use", id: "t1", name: "shell_exec", input: { command: "ls -la" } },
        ]),
        tool_results: JSON.stringify([
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: "total 42\ndrwxr-xr-x 5 user user 4096 Apr 13 file1.txt\nfile2.txt",
          },
        ]),
      });

    const result = await estimateConversationTokens(db, conversationId);
    expect(result.totalTokens).toBeGreaterThan(10); // Trigger + tool name + tool result
  });

  it("sizes an image-bearing tool_result by placeholder text, not by its array length", async () => {
    await insertTurn(db, conversationId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "Look at the chart" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", conversationId)
      .where("sequence", 1)
      .update({
        tool_results: JSON.stringify([
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              { type: "text", text: "x".repeat(400) },
              { type: "image", media_type: "image/png", data: "A".repeat(40_000) },
            ],
          },
        ]),
      });

    const result = await estimateConversationTokens(db, conversationId);
    // 400 chars of text (~100 tokens) must count; the 40k of base64 must not.
    expect(result.totalTokens).toBeGreaterThan(100);
    expect(result.totalTokens).toBeLessThan(150);
  });

  it("counts image placeholder cost when a trigger carries contentBlocks (M33.8b)", async () => {
    // Image bytes never reach the estimate — placeholder text is the
    // size proxy. So the same trigger with-vs-without a giant base64
    // payload differs by only the placeholder's small cost.
    await insertTurn(db, conversationId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "look at this" }),
      completed_at: new Date().toISOString(),
    });
    await insertTurn(db, conversationId, 2, {
      trigger: JSON.stringify({
        kind: "human",
        text: "look at this",
        contentBlocks: [{ type: "image", media_type: "image/png", data: "A".repeat(4096) }],
      }),
      completed_at: new Date().toISOString(),
    });

    const result = await estimateConversationTokens(db, conversationId);
    expect(result.perTurn).toHaveLength(2);
    const textOnly = result.perTurn[0].tokens;
    const withImage = result.perTurn[1].tokens;
    expect(withImage).toBeGreaterThan(textOnly);
    // Placeholder is "[image: image/png, 3 KB]" (~24 chars → ~6 tokens),
    // not 4096 raw bytes (~1024 tokens). Difference stays well under 20.
    expect(withImage - textOnly).toBeLessThan(20);
  });

  it("returns per-turn breakdown", async () => {
    await insertTurn(db, conversationId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "Short" }),
      completed_at: new Date().toISOString(),
    });
    await insertTurn(db, conversationId, 2, {
      trigger: JSON.stringify({
        kind: "human",
        text: "A much longer message with more content to estimate",
      }),
      completed_at: new Date().toISOString(),
    });

    const result = await estimateConversationTokens(db, conversationId);
    expect(result.perTurn).toHaveLength(2);
    expect(result.perTurn[0].sequence).toBe(1);
    expect(result.perTurn[1].sequence).toBe(2);
    expect(result.perTurn[1].tokens).toBeGreaterThan(result.perTurn[0].tokens);
  });
});
