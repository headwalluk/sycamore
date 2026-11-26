/**
 * Regression test for trigger-runner consolidation-watermark handling.
 *
 * The chat-socket dispatch path reads the watermark from
 * `memory_strategy_state` and passes it through to `buildChatRequest`
 * so `loadConversationHistory` skips already-consolidated turns. The
 * trigger-runner path (used for WhatsApp inbound messages, cron firings,
 * event-driven dispatches) historically did NOT — every dispatch
 * re-loaded the full conversation history regardless of consolidation
 * state, burning tokens on every turn and eventually overflowing
 * Claude's 200K context window.
 *
 * This test pins the fix: after a watermark is set, a trigger-runner
 * dispatch must produce a request whose `messages[]` contains only the
 * unconsolidated tail plus the new trigger.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import {
  registerProvider,
  clearProviders,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { runTrigger } from "../src/scheduler/trigger-runner.js";
import type { TriggerQueueRow, TriggerRunnerDeps } from "../src/scheduler/types.js";
import type { HumanTrigger } from "../src/chat/triggers.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { Tool } from "../src/tools/types.js";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";

class StubProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  /** Last request the stub received — the regression assertion looks here. */
  lastRequest: CanonicalRequest | null = null;
  async send(req: CanonicalRequest): Promise<CanonicalResponse> {
    this.lastRequest = req;
    return {
      provider: "anthropic",
      model: "stub-model",
      content: [{ type: "text", text: "ack" }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 1 },
    };
  }
}

const STRATEGY_NAME = "test-strategy";
const ALIASES = { default: "anthropic/stub-model" };

async function setWatermark(db: Knex, conversationId: string, watermark: number): Promise<void> {
  await db("memory_strategy_state").insert({
    id: randomUUID(),
    strategy_name: STRATEGY_NAME,
    scope_kind: "conversation",
    scope_id: conversationId,
    state: JSON.stringify({
      consolidation_watermark: watermark,
      last_consolidated_at: new Date().toISOString(),
      estimated_tokens_at_consolidation: 0,
    }),
    updated_at: new Date().toISOString(),
  });
}

async function insertCompletedTurn(
  db: Knex,
  conversationId: string,
  sequence: number,
  text: string,
): Promise<void> {
  await insertTurn(db, conversationId, sequence, {
    trigger: JSON.stringify({ kind: "human", text }),
    completed_at: new Date().toISOString(),
  });
}

function mkHumanTriggerRow(args: { targetId: string; text: string }): TriggerQueueRow {
  const payload: HumanTrigger = { kind: "human", text: args.text };
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    kind: "human",
    target_kind: "conversation",
    target_id: args.targetId,
    payload: JSON.stringify(payload),
    enqueued_at: now,
    not_before: now,
    status: "pending",
    picked_up_at: null,
    processed_at: null,
    attempts: 0,
    last_error: null,
    resulting_turn_id: null,
  };
}

function mkDeps(db: Knex, principalId: string): TriggerRunnerDeps {
  return {
    db,
    memoryStrategy: {
      name: STRATEGY_NAME,
      description: "test strategy",
      assembleContext: vi.fn().mockResolvedValue([]),
      snapshot: vi.fn().mockResolvedValue({ fingerprint: "", takenAt: Date.now() }),
      consolidateConversation: vi.fn().mockResolvedValue(undefined),
      consolidateTask: vi.fn().mockResolvedValue(undefined),
      dream: vi.fn().mockResolvedValue(undefined),
      compressTurn: vi.fn().mockResolvedValue({}),
      dreamRequiresExclusiveLock: vi.fn().mockReturnValue(true),
    },
    aliases: ALIASES,
    getEnabledTools: () => [],
    defaultMaxTokens: 1024,
    principalId,
    toolRegistry: new ToolRegistry("test"),
    strategyName: STRATEGY_NAME,
    shortTermDir: "/tmp/sycamore-test/short-term",
    compressionSweepConfig: { enabled: false, maxAttempts: 3, hotBufferSize: 3 },
    consolidationConfig: {
      modelAlias: "default",
      temperature: 0.2,
      thresholdTokens: 8000,
      targetPct: 40,
      minKeepTurns: 8,
      maxTokens: 4096,
    },
    autoTitleConfig: { afterTurns: 6, modelAlias: "default" },
  };
}

describe("runTrigger — consolidation watermark", () => {
  let db: Knex;
  let principalId: string;
  let conversationId: string;
  let stub: StubProvider;

  beforeEach(async () => {
    clearProviders();
    stub = new StubProvider();
    registerProvider(stub);

    db = await createTestDb();
    principalId = await insertPrincipal(db);
    conversationId = await insertConversation(db, principalId);
  });

  afterEach(async () => {
    await db.destroy();
    clearProviders();
  });

  it("only loads turns past the watermark into messages[]", async () => {
    // 5 consolidated turns + 2 unconsolidated turns. Watermark = 5.
    for (let seq = 1; seq <= 5; seq++) {
      await insertCompletedTurn(db, conversationId, seq, `consolidated ${seq}`);
    }
    await insertCompletedTurn(db, conversationId, 6, "tail-1");
    await insertCompletedTurn(db, conversationId, 7, "tail-2");
    await setWatermark(db, conversationId, 5);

    const row = mkHumanTriggerRow({ targetId: conversationId, text: "new" });
    await db("trigger_queue").insert(row);
    await runTrigger(row, mkDeps(db, principalId), { retryLimit: 1, retryBackoffSeconds: 1 });

    expect(stub.lastRequest).not.toBeNull();
    // 2 tail turns (each renders as one user message — completed turns
    // with empty assistant_blocks/tool_results from insertTurn defaults
    // produce the user side only) + the new trigger user message.
    const messages = stub.lastRequest!.messages;
    expect(messages.length).toBe(3);

    // None of the consolidated turns should appear in the rendered
    // history. Each was inserted with a unique `text` we can scan for.
    const wireText = JSON.stringify(messages);
    for (let seq = 1; seq <= 5; seq++) {
      expect(wireText).not.toContain(`consolidated ${seq}`);
    }
    // The unconsolidated tail does appear.
    expect(wireText).toContain("tail-1");
    expect(wireText).toContain("tail-2");
    // The new trigger does appear.
    expect(wireText).toContain("new");
  });

  it("falls back to loading the full history when no watermark exists", async () => {
    // Two completed turns, no memory_strategy_state row at all — first
    // dispatch on a fresh conversation. `getConversationWatermark`
    // returns 0; `loadConversationHistory` includes everything.
    await insertCompletedTurn(db, conversationId, 1, "turn-1");
    await insertCompletedTurn(db, conversationId, 2, "turn-2");

    const row = mkHumanTriggerRow({ targetId: conversationId, text: "newer" });
    await db("trigger_queue").insert(row);
    await runTrigger(row, mkDeps(db, principalId), { retryLimit: 1, retryBackoffSeconds: 1 });

    expect(stub.lastRequest).not.toBeNull();
    const messages = stub.lastRequest!.messages;
    // Two history user messages + the new trigger user message.
    expect(messages.length).toBe(3);
    const wireText = JSON.stringify(messages);
    expect(wireText).toContain("turn-1");
    expect(wireText).toContain("turn-2");
    expect(wireText).toContain("newer");
  });

  it("respects a watermark equal to the latest sequence (empty history)", async () => {
    // Three completed turns, all consolidated. Trigger-runner should
    // dispatch a request with only the new trigger in messages[].
    await insertCompletedTurn(db, conversationId, 1, "old-1");
    await insertCompletedTurn(db, conversationId, 2, "old-2");
    await insertCompletedTurn(db, conversationId, 3, "old-3");
    await setWatermark(db, conversationId, 3);

    const row = mkHumanTriggerRow({ targetId: conversationId, text: "fresh" });
    await db("trigger_queue").insert(row);
    await runTrigger(row, mkDeps(db, principalId), { retryLimit: 1, retryBackoffSeconds: 1 });

    expect(stub.lastRequest).not.toBeNull();
    const messages = stub.lastRequest!.messages;
    expect(messages.length).toBe(1);
    expect(JSON.stringify(messages)).toContain("fresh");
  });
});

describe("runTrigger — tool authority", () => {
  let db: Knex;

  /** Calls `whoami` once, then answers. */
  class ToolCallingStub extends ModelProvider {
    readonly name = "anthropic";
    readonly capabilities: ProviderCapabilities = {
      streaming: false,
      cacheControl: false,
      nativeTools: true,
    };
    private calls = 0;
    async send(unusedReq: CanonicalRequest): Promise<CanonicalResponse> {
      this.calls++;
      const isFirstCall = this.calls === 1;
      return {
        provider: "anthropic",
        model: "stub-model",
        content: isFirstCall
          ? [{ type: "tool_use", id: "tu_1", name: "whoami", input: {} }]
          : [{ type: "text", text: "done" }],
        stopReason: isFirstCall ? "tool_use" : "end_turn",
        usage: { inputTokens: 10, outputTokens: 1 },
      };
    }
  }

  beforeEach(async () => {
    clearProviders();
    registerProvider(new ToolCallingStub());
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
    clearProviders();
  });

  it("runs an event's tools as the conversation's owner, not the node operator", async () => {
    const operatorId = await insertPrincipal(db, { display_name: "Operator" });
    const ownerId = await insertPrincipal(db, { display_name: "Teammate" });
    const conversationId = await insertConversation(db, ownerId);
    const seenPrincipals: Array<string | undefined> = [];
    const whoami: Tool = {
      name: "whoami",
      description: "reports the principal",
      input_schema: { type: "object" },
      category: "introspection",
      capability_tags: [],
      required_scopes: [],
      available_in: ["always"],
      timeout_seconds: 5,
      cost_hint: "cheap",
      dev_only: false,
      mcp_exposable: false,
      toCanonicalSchema() {
        return { name: this.name, description: this.description, input_schema: this.input_schema };
      },
      async handler(unusedInput, context) {
        seenPrincipals.push(context.principalId);
        return { success: true, content: "ok" };
      },
    };
    const registry = new ToolRegistry("test");
    registry.register(whoami);
    const deps: TriggerRunnerDeps = {
      ...mkDeps(db, operatorId),
      toolRegistry: registry,
      getEnabledTools: () => [whoami.toCanonicalSchema()],
    };

    const row = mkHumanTriggerRow({ targetId: conversationId, text: "who am I?" });
    await db("trigger_queue").insert(row);
    await runTrigger(row, deps, { retryLimit: 1, retryBackoffSeconds: 1 });

    expect(seenPrincipals).toEqual([ownerId]);
  });
});
