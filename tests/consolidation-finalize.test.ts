/**
 * Tests for finalizeConversation and hasUnconsolidatedTurns.
 *
 * Covers the conversation wrap-up at `/new` boundaries (M5c).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Knex } from "knex";
import {
  consolidateIfNeeded,
  finalizeConversation,
  hasUnconsolidatedTurns,
  getConversationWatermark,
  MONOLOGUE_SHORT_TERM_HEADING,
  type ConsolidationConfig,
  type ConsolidationDeps,
} from "../src/memory/consolidation-executor.js";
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
  stopReason: "end_turn" | "max_tokens" = "end_turn";
  async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
    this.callCount++;
    return {
      content: [{ type: "text", text: "## 2026-04-15\n\n- summarised tail\n" }],
      stopReason: this.stopReason,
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

describe("finalizeConversation", () => {
  let db: Knex;
  let shortTermDir: string;
  let provider: StubProvider;
  let deps: ConsolidationDeps;
  let principalId: string;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
    shortTermDir = mkdtempSync(join(tmpdir(), "sycamore-finalize-"));
    clearProviders();
    provider = new StubProvider();
    registerProvider(provider);
    deps = {
      db,
      aliases: { fast: "stub/stub-model" },
      shortTermDir,
      strategyName: STRATEGY,
    };
  });

  afterEach(async () => {
    clearProviders();
    rmSync(shortTermDir, { recursive: true, force: true });
    await db.destroy();
  });

  it("is a no-op when the conversation has no completed turns past the watermark", async () => {
    const conversationId = await insertConversation(db, principalId);

    const result = await finalizeConversation(deps, config, conversationId);

    expect(result.consolidated).toBe(false);
    expect(result.turnsConsolidated).toBe(0);
    expect(provider.callCount).toBe(0);
    expect(readdirSync(shortTermDir)).toHaveLength(0);
  });

  it("drains every completed turn past the watermark, even below threshold", async () => {
    const conversationId = await insertConversation(db, principalId);
    // Three small completed turns — well under thresholdTokens, and only
    // three turns total (consolidateIfNeeded would refuse because of
    // minKeepTurns=8). finalize must still drain them.
    for (let seq = 1; seq <= 3; seq++) {
      await insertTurn(db, conversationId, seq, {
        completed_at: new Date().toISOString(),
        trigger: JSON.stringify({ kind: "human", text: `msg ${seq}` }),
      });
    }

    const result = await finalizeConversation(deps, config, conversationId);

    expect(result.consolidated).toBe(true);
    expect(result.turnsConsolidated).toBe(3);
    expect(result.newWatermark).toBe(3);
    expect(provider.callCount).toBe(1);
    expect(readdirSync(shortTermDir)).toHaveLength(1);

    const watermark = await getConversationWatermark(db, STRATEGY, conversationId);
    expect(watermark).toBe(3);
  });

  it("leaves the watermark and writes nothing when the summary was cut off at max_tokens", async () => {
    const conversationId = await insertConversation(db, principalId);
    for (let seq = 1; seq <= 3; seq++) {
      await insertTurn(db, conversationId, seq, {
        completed_at: new Date().toISOString(),
        trigger: JSON.stringify({ kind: "human", text: `msg ${seq}` }),
      });
    }
    provider.stopReason = "max_tokens";

    const result = await finalizeConversation(deps, config, conversationId);

    expect(result.consolidated).toBe(false);
    expect(readdirSync(shortTermDir)).toHaveLength(0);
    const watermark = await getConversationWatermark(db, STRATEGY, conversationId);
    expect(watermark).toBe(0);
  });

  it("consolidation leaves the watermark when its summary was cut off at max_tokens", async () => {
    const conversationId = await insertConversation(db, principalId);
    for (let seq = 1; seq <= 6; seq++) {
      await insertTurn(db, conversationId, seq, {
        completed_at: new Date().toISOString(),
        trigger: JSON.stringify({ kind: "human", text: `message number ${seq} `.repeat(50) }),
      });
    }
    provider.stopReason = "max_tokens";
    const eagerConfig: ConsolidationConfig = { ...config, thresholdTokens: 1, minKeepTurns: 1 };

    const result = await consolidateIfNeeded(deps, eagerConfig, conversationId);

    expect(provider.callCount).toBe(1);
    expect(result.consolidated).toBe(false);
    expect(readdirSync(shortTermDir)).toHaveLength(0);
    expect(await getConversationWatermark(db, STRATEGY, conversationId)).toBe(0);
  });

  it("files a monologue's wrap-up under short-term/self/ with the monologue heading", async () => {
    const conversationId = await insertConversation(db, principalId, { origin: "monologue" });
    await insertTurn(db, conversationId, 1, { completed_at: new Date().toISOString() });

    const result = await finalizeConversation(deps, config, conversationId);

    expect(result.consolidated).toBe(true);
    expect(readdirSync(shortTermDir)).toEqual(["self"]);
    const [file] = readdirSync(join(shortTermDir, "self"));
    const body = readFileSync(join(shortTermDir, "self", file), "utf-8");
    expect(body.startsWith(MONOLOGUE_SHORT_TERM_HEADING)).toBe(true);
    expect(body).toContain("summarised tail");
  });

  it("ignores turns that haven't completed yet", async () => {
    const conversationId = await insertConversation(db, principalId);
    await insertTurn(db, conversationId, 1, { completed_at: new Date().toISOString() });
    await insertTurn(db, conversationId, 2, { completed_at: new Date().toISOString() });
    // In-flight turn — no completed_at.
    await insertTurn(db, conversationId, 3, {});

    const result = await finalizeConversation(deps, config, conversationId);

    expect(result.consolidated).toBe(true);
    expect(result.turnsConsolidated).toBe(2);
    expect(result.newWatermark).toBe(2);
  });
});

describe("hasUnconsolidatedTurns", () => {
  let db: Knex;
  let principalId: string;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("returns false for an empty conversation", async () => {
    const conversationId = await insertConversation(db, principalId);
    expect(await hasUnconsolidatedTurns(db, STRATEGY, conversationId)).toBe(false);
  });

  it("returns false when only an in-flight turn exists", async () => {
    const conversationId = await insertConversation(db, principalId);
    await insertTurn(db, conversationId, 1, {});
    expect(await hasUnconsolidatedTurns(db, STRATEGY, conversationId)).toBe(false);
  });

  it("returns true when a completed turn sits past the watermark", async () => {
    const conversationId = await insertConversation(db, principalId);
    await insertTurn(db, conversationId, 1, { completed_at: new Date().toISOString() });
    expect(await hasUnconsolidatedTurns(db, STRATEGY, conversationId)).toBe(true);
  });
});
