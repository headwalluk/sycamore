import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";
import { loadConversationHistory } from "../src/chat/request-builder.js";
import { compressionSweep, DEFAULT_SWEEP_CONFIG } from "../src/chat/compression-sweep.js";
import type { MemoryStrategy, TurnCompressionResult } from "../src/memory/types.js";

function makeStrategy(
  compressTurn: (turnId: string) => Promise<TurnCompressionResult>,
): MemoryStrategy {
  return {
    name: "test",
    description: "test",
    assembleContext: vi.fn().mockResolvedValue([]),
    snapshot: vi.fn().mockResolvedValue({ fingerprint: "", takenAt: Date.now() }),
    consolidateConversation: vi.fn().mockResolvedValue(undefined),
    consolidateTask: vi.fn().mockResolvedValue(undefined),
    dream: vi.fn().mockResolvedValue(undefined),
    compressTurn: vi.fn(compressTurn),
    dreamRequiresExclusiveLock: vi.fn().mockReturnValue(true),
  };
}

describe("compressionSweep", () => {
  let db: Knex;
  // Tests below that assert per-turn behaviour on a single inserted turn
  // need the hot buffer out of the way — otherwise the single turn sits in
  // the buffer and never gets compressed. The hot-buffer behaviour itself
  // has its own dedicated test further down.
  const noBufferConfig = { ...DEFAULT_SWEEP_CONFIG, hotBufferSize: 0 };

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("writes summaries returned by the strategy to the shadow columns", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });

    const strategy = makeStrategy(async () => ({
      toolResultsSummary: "TOOL SUMMARY",
    }));

    await compressionSweep({ db, strategy }, noBufferConfig, convId);

    const row = await db("turns").where("conversation_id", convId).first();
    expect(row.tool_results_summary).toBe("TOOL SUMMARY");
    expect(row.trigger_summary).toBeNull();
    expect(row.assistant_blocks_summary).toBeNull();
    expect(row.compressed_at).not.toBeNull();
  });

  it("increments compression_attempts on failure and stops after maxAttempts", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    const id = await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });

    const strategy = makeStrategy(async () => {
      throw new Error("boom");
    });

    // Three attempts fire; the fourth call should skip the turn entirely.
    await compressionSweep({ db, strategy }, noBufferConfig, convId);
    await compressionSweep({ db, strategy }, noBufferConfig, convId);
    await compressionSweep({ db, strategy }, noBufferConfig, convId);
    await compressionSweep({ db, strategy }, noBufferConfig, convId);

    const row = await db("turns").where("id", id).first();
    expect(row.compression_attempts).toBe(3);
    expect(strategy.compressTurn).toHaveBeenCalledTimes(3);
  });

  it("skips turns that already have all three summaries populated", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    const id = await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });
    await db("turns").where("id", id).update({
      trigger_summary: "T",
      assistant_blocks_summary: "A",
      tool_results_summary: "R",
      compressed_at: new Date().toISOString(),
    });

    const strategy = makeStrategy(async () => ({}));
    await compressionSweep({ db, strategy }, noBufferConfig, convId);

    expect(strategy.compressTurn).not.toHaveBeenCalled();
  });

  it("exempts the N most-recent turns from compression (hot buffer)", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    for (let seq = 1; seq <= 5; seq++) {
      await insertTurn(db, convId, seq, { completed_at: new Date().toISOString() });
    }

    const strategy = makeStrategy(async () => ({ toolResultsSummary: "S" }));
    await compressionSweep({ db, strategy }, { ...DEFAULT_SWEEP_CONFIG, hotBufferSize: 3 }, convId);

    // Only the two oldest turns (sequence 1 and 2) should have been
    // compressed; the top three (3, 4, 5) are in the hot buffer.
    const rows = await db("turns")
      .where("conversation_id", convId)
      .orderBy("sequence", "asc")
      .select("sequence", "tool_results_summary");
    expect(rows.map((r) => r.tool_results_summary)).toEqual(["S", "S", null, null, null]);
    expect(strategy.compressTurn).toHaveBeenCalledTimes(2);
  });

  it("does nothing when disabled", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });

    const strategy = makeStrategy(async () => ({ toolResultsSummary: "X" }));
    await compressionSweep(
      { db, strategy },
      { enabled: false, maxAttempts: 3, hotBufferSize: 0 },
      convId,
    );

    expect(strategy.compressTurn).not.toHaveBeenCalled();
  });
});

describe("loadConversationHistory: summary fallback", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("uses trigger_summary instead of raw trigger when present", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "this was a long paste" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "reply" }]),
        trigger_summary: "compressed user message",
      });

    const history = await loadConversationHistory(db, convId);
    expect(history[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: expect.stringMatching(/^<sent at=/) },
        { type: "text", text: "compressed user message" },
      ],
    });
  });

  it("uses assistant_blocks_summary for non-tool turns", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "hi" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "long original reply" }]),
        assistant_blocks_summary: "compressed reply",
      });

    const history = await loadConversationHistory(db, convId);
    expect(history[1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "compressed reply" }],
    });
  });

  it("rewrites tool_result content to the summary while preserving tool_use_id", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "go" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .update({
        assistant_blocks: JSON.stringify([
          { type: "tool_use", id: "tu_1", name: "file_read", input: { path: "x" } },
          { type: "text", text: "done" },
        ]),
        tool_results: JSON.stringify([
          { type: "tool_result", tool_use_id: "tu_1", content: "BIG RAW PAYLOAD" },
        ]),
        tool_results_summary: "tiny summary",
      });

    const history = await loadConversationHistory(db, convId);
    const toolResultMsg = history.find(
      (m) =>
        m.role === "user" &&
        Array.isArray(m.content) &&
        m.content.some((b) => b.type === "tool_result"),
    );
    expect(toolResultMsg).toBeDefined();
    const block = (
      toolResultMsg!.content as Array<{ type: string; tool_use_id?: string; content?: string }>
    )[0];
    expect(block.type).toBe("tool_result");
    expect(block.tool_use_id).toBe("tu_1");
    expect(block.content).toBe("tiny summary");
  });
});
