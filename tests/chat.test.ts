import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";
import { renderTriggerAsUserMessage, type Trigger } from "../src/chat/triggers.js";
import { loadConversationHistory, buildChatRequest } from "../src/chat/request-builder.js";
import {
  createConversation,
  createInflightTurn,
  completeTurn,
  failTurn,
} from "../src/chat/turn-manager.js";
import type { MemoryScope, MemoryStrategy } from "../src/memory/types.js";

/** Any `<sent>` tag block (M53) at the start of a user message. */
const anySentTag = {
  type: "text",
  text: expect.stringMatching(/^<sent at="[^"]+"( since_previous="[^"]+")?\/>$/),
};

/** A user message as it reaches the model: its `<sent>` tag, then its text. */
function taggedUserText(text: string): { role: "user"; content: unknown[] } {
  return { role: "user", content: [anySentTag, { type: "text", text }] };
}

// ── Stub memory strategy ──────────────────────────────────────────

function stubMemoryStrategy(): MemoryStrategy {
  return {
    name: "stub",
    description: "Stub for testing",
    async assembleContext() {
      return [{ tier: "soul", content: "You are a test agent.", cacheHint: "ephemeral" }];
    },
    async snapshot() {
      return { fingerprint: "stub", takenAt: Date.now() };
    },
    async consolidateConversation() {},
    async consolidateTask() {},
    async dream() {},
    async compressTurn() {
      return {};
    },
    dreamRequiresExclusiveLock() {
      return true;
    },
  };
}

// ── Trigger rendering ─────────────────────────────────────────────

describe("renderTriggerAsUserMessage", () => {
  it("renders a human trigger as a plain user message", () => {
    const trigger: Trigger = { kind: "human", text: "Hello!" };
    const msg = renderTriggerAsUserMessage(trigger);
    expect(msg).toEqual({ role: "user", content: "Hello!" });
  });

  it("renders a system cron trigger with name and fired-at time", () => {
    const trigger: Trigger = {
      kind: "cron",
      cronName: "nightly-cleanup",
      cronJobId: "abc-123",
      firedAt: "2026-04-13T03:00:00.000Z",
    };
    const msg = renderTriggerAsUserMessage(trigger);
    expect(msg.role).toBe("user");
    expect(msg.content).toContain("[Cron: nightly-cleanup");
    expect(msg.content).toContain("2026-04-13T03:00:00.000Z");
  });

  it("renders a conversational cron trigger with the prompt as content", () => {
    const trigger: Trigger = {
      kind: "cron",
      cronName: "morning-joke",
      cronJobId: "def-456",
      firedAt: "2026-04-13T06:00:00.000Z",
      prompt: "Tell me an IT joke I haven't heard before.",
    };
    const msg = renderTriggerAsUserMessage(trigger);
    expect(msg.content).toContain("[Cron: morning-joke]");
    expect(msg.content).toContain("Tell me an IT joke");
  });

  it("renders a task report trigger", () => {
    const trigger: Trigger = {
      kind: "task_report",
      taskId: "abc",
      taskName: "Research plugins",
      summary: "Found 3 vulnerabilities.",
    };
    const msg = renderTriggerAsUserMessage(trigger);
    expect(msg.content).toContain("[Task report: Research plugins]");
    expect(msg.content).toContain("Found 3 vulnerabilities.");
  });

  // ── M33.8b: human triggers with image attachments ──
  it("renders a human trigger with contentBlocks as a text+image array", () => {
    const trigger: Trigger = {
      kind: "human",
      text: "Have a look at this:",
      contentBlocks: [{ type: "image", media_type: "image/png", data: "ZmFrZS1ieXRlcw==" }],
    };
    const msg = renderTriggerAsUserMessage(trigger);
    expect(msg.role).toBe("user");
    expect(Array.isArray(msg.content)).toBe(true);
    expect(msg.content).toEqual([
      { type: "text", text: "Have a look at this:" },
      { type: "image", media_type: "image/png", data: "ZmFrZS1ieXRlcw==" },
    ]);
  });

  it("preserves source order across multiple image blocks", () => {
    const trigger: Trigger = {
      kind: "human",
      text: "Compare these:",
      contentBlocks: [
        { type: "image", media_type: "image/png", data: "Zmlyc3Q=" },
        { type: "image", media_type: "image/jpeg", data: "c2Vjb25k" },
      ],
    };
    const msg = renderTriggerAsUserMessage(trigger);
    expect(msg.content).toEqual([
      { type: "text", text: "Compare these:" },
      { type: "image", media_type: "image/png", data: "Zmlyc3Q=" },
      { type: "image", media_type: "image/jpeg", data: "c2Vjb25k" },
    ]);
  });

  it("falls back to plain string content when contentBlocks is empty", () => {
    const trigger: Trigger = {
      kind: "human",
      text: "No images here.",
      contentBlocks: [],
    };
    const msg = renderTriggerAsUserMessage(trigger);
    expect(msg).toEqual({ role: "user", content: "No images here." });
  });

  it("falls back to plain string content when contentBlocks is undefined", () => {
    const trigger: Trigger = { kind: "human", text: "Plain text only." };
    const msg = renderTriggerAsUserMessage(trigger);
    expect(msg).toEqual({ role: "user", content: "Plain text only." });
  });
});

// ── Conversation history loading ──────────────────────────────────

describe("loadConversationHistory", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("returns an empty array for a conversation with no turns", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    const history = await loadConversationHistory(db, convId);
    expect(history).toEqual([]);
  });

  it("loads completed turns in sequence order", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "First message" }),
      completed_at: new Date().toISOString(),
    });
    // Update assistant_blocks on the turn.
    await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "First response" }]),
      });

    await insertTurn(db, convId, 2, {
      trigger: JSON.stringify({ kind: "human", text: "Second message" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 2)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "Second response" }]),
      });

    const history = await loadConversationHistory(db, convId);
    // 2 turns × 2 messages each (user + assistant) = 4 messages
    expect(history).toHaveLength(4);
    expect(history[0]).toEqual(taggedUserText("First message"));
    expect(history[2]).toEqual(taggedUserText("Second message"));
  });

  it("excludes in-flight turns (completed_at is null)", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "Completed" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "Response" }]),
      });

    // In-flight turn — no completed_at.
    await insertTurn(db, convId, 2, {
      trigger: JSON.stringify({ kind: "human", text: "In-flight" }),
    });

    const history = await loadConversationHistory(db, convId);
    expect(history).toHaveLength(2); // Only the completed turn
  });

  it("drops orphan tool_use blocks whose id has no matching tool_result (M9.16.2)", async () => {
    // Simulates a turn persisted under the pre-fix dispatcher: the final
    // round's tool_use is in assistant_blocks with no matching entry in
    // tool_results. Strict providers reject replay; reconstruction must
    // heal by dropping the orphan.
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "do stuff" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([
          { type: "tool_use", id: "tu_paired", name: "echo", input: {} },
          { type: "tool_use", id: "tu_orphan", name: "echo", input: {} },
          { type: "text", text: "partial answer" },
        ]),
        tool_results: JSON.stringify([
          { type: "tool_result", tool_use_id: "tu_paired", content: "ok" },
        ]),
      });

    const history = await loadConversationHistory(db, convId);

    // Find the assistant message that carries tool_use blocks. It must
    // contain exactly the paired id and exclude the orphan.
    const assistantToolMsg = history.find(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some((b) => b.type === "tool_use"),
    );
    expect(assistantToolMsg).toBeDefined();
    const toolUseIds = (assistantToolMsg!.content as Array<{ type: string; id?: string }>)
      .filter((b) => b.type === "tool_use")
      .map((b) => b.id);
    expect(toolUseIds).toEqual(["tu_paired"]);

    // Every tool_use in the reconstructed history must have a matching
    // tool_result in the next user message — the invariant Anthropic
    // direct enforces.
    for (let i = 0; i < history.length; i++) {
      const msg = history[i];
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      const toolUses = msg.content.filter((b) => b.type === "tool_use") as Array<{ id: string }>;
      if (toolUses.length === 0) continue;
      const next = history[i + 1];
      expect(next?.role).toBe("user");
      const nextContent = Array.isArray(next!.content) ? next!.content : [];
      const resultIds = new Set(
        nextContent
          .filter((b) => b.type === "tool_result")
          .map((b) => (b as { tool_use_id: string }).tool_use_id),
      );
      for (const tu of toolUses) {
        expect(resultIds.has(tu.id)).toBe(true);
      }
    }
  });

  it("falls through to text-only when every tool_use is an orphan", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "hi" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([
          { type: "tool_use", id: "tu_orphan_only", name: "echo", input: {} },
          { type: "text", text: "couldn't finish" },
        ]),
        tool_results: JSON.stringify([
          { type: "tool_result", tool_use_id: "tu_unrelated", content: "stale" },
        ]),
      });

    const history = await loadConversationHistory(db, convId);

    // No message in the history should contain any tool_use or tool_result
    // blocks — the reconstruction fell back to text-only.
    for (const msg of history) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        expect(block.type).not.toBe("tool_use");
        expect(block.type).not.toBe("tool_result");
      }
    }
    // The text block from the assistant survives.
    const assistantText = history.find(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some((b) => b.type === "text"),
    );
    expect(assistantText).toBeDefined();
  });

  // ── M9.16.3: empty tool_results + tool_use in assistant_blocks ──
  it("heals a turn with tool_use blocks but completely empty tool_results", async () => {
    // The Zee-on-2026-06-07 failure mode: a tool call crashed before
    // any tool_result was persisted, leaving an orphan tool_use in
    // assistant_blocks and tool_results = []. Pre-fix, the bottom
    // branch happily emitted the raw blocks and the provider rejected.
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "send a message" }),
      completed_at: new Date().toISOString(),
    });
    const turnId = (await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .first("id"))!.id as string;
    await db("turns")
      .where("id", turnId)
      .update({
        assistant_blocks: JSON.stringify([
          { type: "text", text: "Let me do that for you." },
          { type: "tool_use", id: "tu_crashed", name: "whatsapp_send", input: { text: "hi" } },
        ]),
        tool_results: JSON.stringify([]),
      });

    const history = await loadConversationHistory(db, convId);

    // No tool_use survives — the orphan was dropped.
    for (const msg of history) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        expect(block.type).not.toBe("tool_use");
      }
    }
    // The healed assistant message includes both the original text and
    // the heal note describing what was elided.
    const assistantMsg = history.find(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some(
          (b) => b.type === "text" && (b as { text: string }).text.includes("Let me do that"),
        ),
    );
    expect(assistantMsg).toBeDefined();
    const texts = (assistantMsg!.content as Array<{ type: string; text: string }>)
      .filter((b) => b.type === "text")
      .map((b) => b.text);
    const healLine = texts.find((t) => t.includes("whatsapp_send"));
    expect(healLine).toBeDefined();
    expect(healLine).toContain("didn't complete");
  });

  it("persists a durable heal to assistant_blocks_summary + tool_results_summary", async () => {
    // After loadConversationHistory heals an orphan, the next request
    // for the same conversation must hit the summary precedence path
    // (line ~156/169) and skip the raw-blocks code entirely. That's
    // both a perf win and the right shape: the heal is a fact about
    // the turn now, not a per-request derivation.
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "x" }),
      completed_at: new Date().toISOString(),
    });
    const turnId = (await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .first("id"))!.id as string;
    await db("turns")
      .where("id", turnId)
      .update({
        assistant_blocks: JSON.stringify([
          { type: "tool_use", id: "tu_x", name: "shell_exec", input: { command: "ls" } },
        ]),
        tool_results: JSON.stringify([]),
      });

    await loadConversationHistory(db, convId);

    const after = await db("turns")
      .where("id", turnId)
      .first("assistant_blocks_summary", "tool_results_summary");
    expect(after.assistant_blocks_summary).toContain("shell_exec");
    expect(after.assistant_blocks_summary).toContain("didn't complete");
    expect(after.tool_results_summary).toContain("Elided");
  });

  it("the heal is idempotent — re-running over a healed turn doesn't churn", async () => {
    // The persisted summary makes the second pass hit the early
    // collapse branch at lines ~156/169 of loadConversationHistory.
    // The DB summary text must NOT change on the second call.
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "y" }),
      completed_at: new Date().toISOString(),
    });
    const turnId = (await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .first("id"))!.id as string;
    await db("turns")
      .where("id", turnId)
      .update({
        assistant_blocks: JSON.stringify([
          { type: "tool_use", id: "tu_z", name: "file_read", input: { path: "/x" } },
        ]),
        tool_results: JSON.stringify([]),
      });

    await loadConversationHistory(db, convId);
    const first = await db("turns")
      .where("id", turnId)
      .first("assistant_blocks_summary", "tool_results_summary");

    // Second pass: should use the summary precedence path, leaving the
    // shadow columns untouched.
    const history = await loadConversationHistory(db, convId);
    const second = await db("turns")
      .where("id", turnId)
      .first("assistant_blocks_summary", "tool_results_summary");
    expect(second.assistant_blocks_summary).toBe(first.assistant_blocks_summary);
    expect(second.tool_results_summary).toBe(first.tool_results_summary);

    // And the in-memory reconstruction on the second pass still emits
    // the collapsed text — no tool_use, no tool_result.
    for (const msg of history) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        expect(block.type).not.toBe("tool_use");
        expect(block.type).not.toBe("tool_result");
      }
    }
  });

  it("uses plural wording when more than one tool_use is orphaned", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "z" }),
      completed_at: new Date().toISOString(),
    });
    const turnId = (await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .first("id"))!.id as string;
    await db("turns")
      .where("id", turnId)
      .update({
        assistant_blocks: JSON.stringify([
          { type: "tool_use", id: "tu_a", name: "shell_exec", input: {} },
          { type: "tool_use", id: "tu_b", name: "file_read", input: {} },
        ]),
        tool_results: JSON.stringify([]),
      });

    await loadConversationHistory(db, convId);
    const after = await db("turns").where("id", turnId).first("assistant_blocks_summary");
    expect(after.assistant_blocks_summary).toContain("2 earlier tool calls");
    expect(after.assistant_blocks_summary).toContain("shell_exec");
    expect(after.assistant_blocks_summary).toContain("file_read");
  });

  // ── M33.8b: human triggers with image attachments ──
  it("reconstructs a human trigger with contentBlocks as a text+image user message", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({
        kind: "human",
        text: "Look at this:",
        contentBlocks: [{ type: "image", media_type: "image/png", data: "ZmFrZS1ieXRlcw==" }],
      }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "Acknowledged." }]),
      });

    const history = await loadConversationHistory(db, convId);
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual({
      role: "user",
      content: [
        anySentTag,
        { type: "text", text: "Look at this:" },
        { type: "image", media_type: "image/png", data: "ZmFrZS1ieXRlcw==" },
      ],
    });
  });

  it("prefers trigger_summary over contentBlocks reconstruction when compressed", async () => {
    // When the turn has been compressed by Layer 3, the summary text
    // is the wire format — image bytes never reach dispatch. This is
    // load-bearing for keeping prompt size bounded as image-bearing
    // turns age past the compression watermark.
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({
        kind: "human",
        text: "Look at this:",
        contentBlocks: [{ type: "image", media_type: "image/png", data: "ZmFrZS1ieXRlcw==" }],
      }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "Acknowledged." }]),
        trigger_summary: "Operator shared an image and asked for review.",
      });

    const history = await loadConversationHistory(db, convId);
    expect(history[0]).toEqual(taggedUserText("Operator shared an image and asked for review."));
  });
});

// ── Turn manager ──────────────────────────────────────────────────

describe("turn manager", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("creates a conversation and returns its ID", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await createConversation(db, {
      principalId,
      title: "Test chat",
      modelAlias: "default",
      origin: "socket",
    });
    expect(typeof convId).toBe("string");

    const row = await db("conversations").where("id", convId).first();
    expect(row.title).toBe("Test chat");
    expect(row.principal_id).toBe(principalId);
  });

  it("creates an in-flight turn with sequence 1 for a new conversation", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await createConversation(db, {
      principalId,
      title: "Test",
      modelAlias: "default",
      origin: "socket",
    });

    const { turnId, sequence } = await createInflightTurn(db, {
      conversationId: convId,
      trigger: { kind: "human", text: "Hello" },
      modelAlias: "default",
    });

    expect(sequence).toBe(1);
    const row = await db("turns").where("id", turnId).first();
    expect(row.completed_at).toBeNull();
    expect(row.trigger_kind).toBe("human");
  });

  it("increments sequence numbers for successive turns", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await createConversation(db, {
      principalId,
      title: "Test",
      modelAlias: "default",
      origin: "socket",
    });

    const t1 = await createInflightTurn(db, {
      conversationId: convId,
      trigger: { kind: "human", text: "First" },
      modelAlias: "default",
    });
    const t2 = await createInflightTurn(db, {
      conversationId: convId,
      trigger: { kind: "human", text: "Second" },
      modelAlias: "default",
    });

    expect(t1.sequence).toBe(1);
    expect(t2.sequence).toBe(2);
  });

  it("completes a turn with response data", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await createConversation(db, {
      principalId,
      title: "Test",
      modelAlias: "default",
      origin: "socket",
    });
    const { turnId } = await createInflightTurn(db, {
      conversationId: convId,
      trigger: { kind: "human", text: "Hi" },
      modelAlias: "default",
    });

    // Callers hand completeTurn the whole-turn `totalUsage` (round-summed,
    // including cache tokens), not just the final round — assert it persists
    // that object intact, since the per-turn cost analysis depends on it.
    await completeTurn(db, turnId, {
      content: [{ type: "text", text: "Hello there!" }],
      stopReason: "end_turn",
      usage: {
        inputTokens: 50,
        outputTokens: 20,
        cacheReadTokens: 4000,
        cacheWriteTokens: 1200,
      },
      model: "claude-sonnet-4-6",
      provider: "anthropic",
    });

    const row = await db("turns").where("id", turnId).first();
    expect(row.completed_at).not.toBeNull();
    expect(JSON.parse(row.assistant_blocks as string)).toEqual([
      { type: "text", text: "Hello there!" },
    ]);
    expect(row.provider_name).toBe("anthropic");
    expect(row.model).toBe("claude-sonnet-4-6");
    expect(JSON.parse(row.usage as string)).toEqual({
      inputTokens: 50,
      outputTokens: 20,
      cacheReadTokens: 4000,
      cacheWriteTokens: 1200,
    });
  });

  it("marks a turn as failed with an error message", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await createConversation(db, {
      principalId,
      title: "Test",
      modelAlias: "default",
      origin: "socket",
    });
    const { turnId } = await createInflightTurn(db, {
      conversationId: convId,
      trigger: { kind: "human", text: "Hi" },
      modelAlias: "default",
    });

    await failTurn(db, turnId, "Provider timeout");

    const row = await db("turns").where("id", turnId).first();
    expect(row.completed_at).not.toBeNull();
    const blocks = JSON.parse(row.assistant_blocks as string);
    expect(blocks[0].text).toContain("Provider timeout");
  });
});

// ── Chat request builder ──────────────────────────────────────────

describe("buildChatRequest", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("builds a request with memory, no history, and the user message", async () => {
    const request = await buildChatRequest(
      {
        conversationId: null,
        userMessage: { role: "user", content: "Hello!" },
        userMessageSentAt: "2026-10-09T09:15:00.000Z",
        target: { provider: "anthropic", model: "claude-sonnet-4-6" },
        tools: [],
        maxTokens: 1024,
      },
      db,
      stubMemoryStrategy(),
    );

    // Four system blocks: the memory block from the stub strategy, the
    // always-on "Helper authoring guide" injected by M31.1, the fixed
    // "Message times" note (M53) and the "Model" note. Without a helpersRoot
    // passed in this test, the "Available helpers" block is suppressed.
    expect(request.system).toHaveLength(4);
    expect(request.system[0].text).toContain("test agent");
    expect(request.system[0].cacheControl).toBe("ephemeral");
    expect(request.system[1].text).toContain("## Authoring helpers");
    expect(request.system[2].text).toContain("## Message times");
    expect(request.system[3].text).toContain("`claude-sonnet-4-6` from the `anthropic` provider");
    expect(request.messages).toHaveLength(1);
    expect(request.messages[0]).toEqual(taggedUserText("Hello!"));
    expect(request.target).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6" });
    expect(request.maxTokens).toBe(1024);
  });

  it("includes conversation history before the new message", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);

    await insertTurn(db, convId, 1, {
      trigger: JSON.stringify({ kind: "human", text: "First" }),
      completed_at: new Date().toISOString(),
    });
    await db("turns")
      .where("conversation_id", convId)
      .where("sequence", 1)
      .update({
        assistant_blocks: JSON.stringify([{ type: "text", text: "Response 1" }]),
      });

    const request = await buildChatRequest(
      {
        conversationId: convId,
        userMessage: { role: "user", content: "Second" },
        userMessageSentAt: "2026-10-09T09:15:00.000Z",
        target: { provider: "anthropic", model: "test" },
        tools: [],
        maxTokens: 1024,
      },
      db,
      stubMemoryStrategy(),
    );

    // History (user + assistant) + new message = 3
    expect(request.messages).toHaveLength(3);
    expect(request.messages[0]).toEqual(taggedUserText("First"));
    expect(request.messages[2]).toEqual(taggedUserText("Second"));
  });

  it("asks the memory strategy for the self bucket only in a monologue (M50)", async () => {
    const principalId = await insertPrincipal(db);
    const chatId = await insertConversation(db, principalId, { contact_id: null });
    const monologueId = await insertConversation(db, principalId, { origin: "monologue" });
    const scopes: MemoryScope[] = [];
    const strategy: MemoryStrategy = {
      ...stubMemoryStrategy(),
      async assembleContext(scope: MemoryScope) {
        scopes.push(scope);
        return [];
      },
    };

    for (const conversationId of [chatId, monologueId]) {
      await buildChatRequest(
        {
          conversationId,
          userMessage: { role: "user", content: "hi" },
          userMessageSentAt: "2026-10-09T09:15:00.000Z",
          target: { provider: "anthropic", model: "test" },
          tools: [],
          maxTokens: 1024,
        },
        db,
        strategy,
      );
    }

    expect(scopes.map((scope) => scope.self)).toEqual([false, true]);
  });

  it("includes tool definitions when provided", async () => {
    const request = await buildChatRequest(
      {
        conversationId: null,
        userMessage: { role: "user", content: "List files" },
        userMessageSentAt: "2026-10-09T09:15:00.000Z",
        target: { provider: "anthropic", model: "test" },
        tools: [
          { name: "shell_exec", description: "Run a command", input_schema: { type: "object" } },
        ],
        maxTokens: 1024,
      },
      db,
      stubMemoryStrategy(),
    );

    expect(request.tools).toHaveLength(1);
    expect(request.tools[0].name).toBe("shell_exec");
  });

  it("marks the last tool for ephemeral caching (cache breakpoint covers the whole tools[] array)", async () => {
    const request = await buildChatRequest(
      {
        conversationId: null,
        userMessage: { role: "user", content: "go" },
        userMessageSentAt: "2026-10-09T09:15:00.000Z",
        target: { provider: "anthropic", model: "test" },
        tools: [
          { name: "a", description: "x", input_schema: { type: "object" } },
          { name: "b", description: "y", input_schema: { type: "object" } },
          { name: "c", description: "z", input_schema: { type: "object" } },
        ],
        maxTokens: 1024,
      },
      db,
      stubMemoryStrategy(),
    );

    expect(request.tools[0].cacheControl).toBeUndefined();
    expect(request.tools[1].cacheControl).toBeUndefined();
    expect(request.tools[2].cacheControl).toBe("ephemeral");
  });
});
