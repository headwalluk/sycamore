/**
 * Tests for closing a named conversation with a memory choice (M51):
 * `discardConversationTail` and `closeConversation`, shared by the
 * socket's `finalize` message and `sycamore conversation close`.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Knex } from "knex";
import {
  discardConversationTail,
  finalizeConversation,
  getConversationWatermark,
  hasUnconsolidatedTurns,
  type ConsolidationConfig,
  type ConsolidationDeps,
} from "../src/memory/consolidation-executor.js";
import { closeConversation, CLOSE_MEMORY_MODE } from "../src/chat/conversation-close.js";
import {
  clearProviders,
  registerProvider,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";

class StubProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };
  callCount = 0;
  isFailing = false;
  async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
    this.callCount++;
    if (this.isFailing) {
      throw new Error("stub provider is down");
    }
    return {
      content: [{ type: "text", text: "## 2026-09-30\n\n- summarised tail\n" }],
      stopReason: "end_turn",
      usage: { inputTokens: 100, outputTokens: 20 },
      model: "stub-model",
      provider: "stub",
    };
  }
}

const STRATEGY = "standard-2026-04";

const config: ConsolidationConfig = {
  modelAlias: "fast",
  temperature: 0.2,
  thresholdTokens: 8000,
  targetPct: 40,
  minKeepTurns: 8,
  maxTokens: 4096,
};

describe("closing a conversation with a memory choice", () => {
  let db: Knex;
  let shortTermDir: string;
  let provider: StubProvider;
  let deps: ConsolidationDeps;
  let principalId: string;

  async function seedConversation(completedTurns: number): Promise<string> {
    const conversationId = await insertConversation(db, principalId, { title: "Robin startup" });
    for (let seq = 1; seq <= completedTurns; seq++) {
      await insertTurn(db, conversationId, seq, { completed_at: new Date().toISOString() });
    }
    return conversationId;
  }

  function listShortTermFiles(): string[] {
    return readdirSync(shortTermDir, { recursive: true }) as string[];
  }

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
    shortTermDir = mkdtempSync(join(tmpdir(), "sycamore-close-"));
    clearProviders();
    provider = new StubProvider();
    registerProvider(provider);
    deps = { db, aliases: { fast: "stub/stub-model" }, shortTermDir, strategyName: STRATEGY };
  });

  afterEach(async () => {
    clearProviders();
    rmSync(shortTermDir, { recursive: true, force: true });
    await db.destroy();
  });

  describe("discardConversationTail", () => {
    it("moves the watermark past the tail without an LLM call or a short-term file", async () => {
      const conversationId = await seedConversation(3);

      const result = await discardConversationTail(db, STRATEGY, conversationId);

      expect(result).toEqual({ turnsDiscarded: 3, newWatermark: 3 });
      expect(await getConversationWatermark(db, STRATEGY, conversationId)).toBe(3);
      expect(await hasUnconsolidatedTurns(db, STRATEGY, conversationId)).toBe(false);
      expect(provider.callCount).toBe(0);
      expect(listShortTermFiles()).toHaveLength(0);
    });

    it("stops a later finalise from folding the discarded turns into memory", async () => {
      const conversationId = await seedConversation(2);
      await discardConversationTail(db, STRATEGY, conversationId);

      const fold = await finalizeConversation(deps, config, conversationId);

      expect(fold.consolidated).toBe(false);
      expect(provider.callCount).toBe(0);
      expect(listShortTermFiles()).toHaveLength(0);
    });

    it("only counts turns above the existing watermark and leaves the turns in place", async () => {
      const conversationId = await seedConversation(2);
      await finalizeConversation(deps, config, conversationId);
      await insertTurn(db, conversationId, 3, { completed_at: new Date().toISOString() });
      await insertTurn(db, conversationId, 4, { completed_at: new Date().toISOString() });

      const result = await discardConversationTail(db, STRATEGY, conversationId);

      expect(result).toEqual({ turnsDiscarded: 2, newWatermark: 4 });
      const turnCount = await db("turns").where("conversation_id", conversationId).count("* as n");
      expect(Number(turnCount[0].n)).toBe(4);
    });

    it("ignores in-flight turns", async () => {
      const conversationId = await seedConversation(1);
      await insertTurn(db, conversationId, 2);

      const result = await discardConversationTail(db, STRATEGY, conversationId);

      expect(result).toEqual({ turnsDiscarded: 1, newWatermark: 1 });
    });

    it("is a no-op when there is no tail", async () => {
      const conversationId = await seedConversation(0);

      const result = await discardConversationTail(db, STRATEGY, conversationId);

      expect(result).toEqual({ turnsDiscarded: 0, newWatermark: 0 });
    });
  });

  describe("closeConversation", () => {
    it("folds the tail into short-term memory and finalises the conversation", async () => {
      const conversationId = await seedConversation(2);
      const foldingFor: string[] = [];

      const result = await closeConversation(deps, config, conversationId, {
        memory: CLOSE_MEMORY_MODE.fold,
        onFolding: (id) => foldingFor.push(id),
      });

      expect(result.turnsFolded).toBe(2);
      expect(result.turnsDiscarded).toBe(0);
      expect(result.conversationTitle).toBe("Robin startup");
      expect(result.wasAlreadyFinalized).toBe(false);
      expect(foldingFor).toEqual([conversationId]);
      expect(listShortTermFiles().length).toBeGreaterThan(0);
      const row = await db("conversations").where("id", conversationId).first("status");
      expect(row.status).toBe("finalized");
    });

    it("discards the tail and finalises the conversation without writing memory", async () => {
      const conversationId = await seedConversation(2);
      const foldingFor: string[] = [];

      const result = await closeConversation(deps, config, conversationId, {
        memory: CLOSE_MEMORY_MODE.discard,
        onFolding: (id) => foldingFor.push(id),
      });

      expect(result.turnsFolded).toBe(0);
      expect(result.turnsDiscarded).toBe(2);
      expect(foldingFor).toEqual([]);
      expect(provider.callCount).toBe(0);
      expect(listShortTermFiles()).toHaveLength(0);
      const row = await db("conversations").where("id", conversationId).first("status");
      expect(row.status).toBe("finalized");
    });

    it("throws and leaves the conversation open when the fold fails", async () => {
      const conversationId = await seedConversation(2);
      provider.isFailing = true;

      await expect(
        closeConversation(deps, config, conversationId, { memory: CLOSE_MEMORY_MODE.fold }),
      ).rejects.toThrow(/left open/);

      const row = await db("conversations").where("id", conversationId).first("status");
      expect(row.status).toBe("active");
      expect(await hasUnconsolidatedTurns(db, STRATEGY, conversationId)).toBe(true);
    });

    it("still deals with the tail of an already-finalised conversation", async () => {
      const conversationId = await seedConversation(2);
      await db("conversations").where("id", conversationId).update({ status: "finalized" });

      const result = await closeConversation(deps, config, conversationId, {
        memory: CLOSE_MEMORY_MODE.discard,
      });

      expect(result.wasAlreadyFinalized).toBe(true);
      expect(result.turnsDiscarded).toBe(2);
      expect(await hasUnconsolidatedTurns(db, STRATEGY, conversationId)).toBe(false);
    });

    it("throws for a conversation that doesn't exist", async () => {
      await expect(
        closeConversation(deps, config, "no-such-conversation", {
          memory: CLOSE_MEMORY_MODE.fold,
        }),
      ).rejects.toThrow(/not found/);
    });
  });
});
