/**
 * The dream's fold of idle open conversations: which ones it folds, and its
 * per-dream cap.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Knex } from "knex";
import {
  DEFAULT_CONSOLIDATION_CONFIG,
  hasUnconsolidatedTurns,
  type ConsolidationDeps,
} from "../src/memory/consolidation-executor.js";
import {
  foldIdleConversations,
  IDLE_FOLD_AFTER_MINUTES,
  IDLE_FOLD_MAX_CONVERSATIONS,
} from "../src/memory/idle-conversation-fold.js";
import {
  clearProviders,
  registerProvider,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalResponse } from "../src/providers/types.js";
import { createTestDb, insertConversation, insertPrincipal, insertTurn } from "./helpers/db.js";

class StubProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };
  async send(): Promise<CanonicalResponse> {
    return {
      content: [{ type: "text", text: "- Talked about the garden." }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      model: "stub-model",
      provider: "stub",
    };
  }
}

const STRATEGY = "standard-2026-04";
const NOW = new Date("2026-11-26T23:00:00.000Z");
const MS_PER_MINUTE = 60_000;

/** An ISO time this many minutes before NOW. */
function minutesAgo(minutes: number): string {
  return new Date(NOW.getTime() - minutes * MS_PER_MINUTE).toISOString();
}

describe("foldIdleConversations", () => {
  let db: Knex;
  let root: string;
  let principalId: string;
  let deps: ConsolidationDeps;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
    root = mkdtempSync(join(tmpdir(), "sycamore-idle-fold-"));
    const shortTermDir = join(root, "short-term");
    mkdirSync(shortTermDir, { recursive: true });
    clearProviders();
    registerProvider(new StubProvider());
    deps = { db, aliases: { fast: "stub/stub-model" }, shortTermDir, strategyName: STRATEGY };
  });

  afterEach(async () => {
    clearProviders();
    rmSync(root, { recursive: true, force: true });
    await db.destroy();
  });

  /** A conversation with one completed turn, last touched `idleMinutes` before NOW. */
  async function conversationWithTail(
    idleMinutes: number,
    overrides: { origin?: string; status?: string } = {},
  ): Promise<string> {
    const updatedAt = minutesAgo(idleMinutes);
    const conversationId = await insertConversation(db, principalId, {
      origin: overrides.origin ?? "socket",
      status: overrides.status ?? "active",
      updated_at: updatedAt,
    });
    await insertTurn(db, conversationId, 1, { created_at: updatedAt, completed_at: updatedAt });
    return conversationId;
  }

  it("folds an idle socket conversation and leaves it open", async () => {
    const idle = await conversationWithTail(IDLE_FOLD_AFTER_MINUTES + 5);

    const result = await foldIdleConversations(deps, DEFAULT_CONSOLIDATION_CONFIG, NOW);

    expect(result).toEqual({ folded: 1, failed: 0, deferred: 0 });
    expect(await hasUnconsolidatedTurns(db, STRATEGY, idle)).toBe(false);
    const row = await db("conversations").where("id", idle).first("status");
    expect(row.status).toBe("active");
  });

  it("leaves a recent conversation, a program's and a closed one alone", async () => {
    const recent = await conversationWithTail(IDLE_FOLD_AFTER_MINUTES - 5);
    const program = await conversationWithTail(IDLE_FOLD_AFTER_MINUTES + 5, { origin: "cron" });
    const closed = await conversationWithTail(IDLE_FOLD_AFTER_MINUTES + 5, {
      status: "finalized",
    });

    const result = await foldIdleConversations(deps, DEFAULT_CONSOLIDATION_CONFIG, NOW);

    expect(result).toEqual({ folded: 0, failed: 0, deferred: 0 });
    for (const conversationId of [recent, program, closed]) {
      expect(await hasUnconsolidatedTurns(db, STRATEGY, conversationId)).toBe(true);
    }
  });

  it("folds at most the cap, newest first, and leaves the rest for the next dream", async () => {
    const extra = 2;
    const ids: string[] = [];
    for (let index = 0; index < IDLE_FOLD_MAX_CONVERSATIONS + extra; index++) {
      ids.push(await conversationWithTail(IDLE_FOLD_AFTER_MINUTES + 10 + index));
    }

    const result = await foldIdleConversations(deps, DEFAULT_CONSOLIDATION_CONFIG, NOW);

    expect(result).toEqual({ folded: IDLE_FOLD_MAX_CONVERSATIONS, failed: 0, deferred: extra });
    const oldest = ids.slice(-extra);
    for (const conversationId of oldest) {
      expect(await hasUnconsolidatedTurns(db, STRATEGY, conversationId)).toBe(true);
    }
  });
});
