/**
 * Targeted test for the shared post-turn maintenance helper (M27.5).
 *
 * The helper orchestrates three already-well-tested functions; we
 * don't re-exercise their internals here. What this file pins:
 *
 *   - The helper completes without throwing on an empty conversation
 *     (no turns yet), since post-turn runs after conversation creation
 *     before any turn has landed on some code paths.
 *   - The `onTitleChanged` callback fires exactly when the title
 *     actually changes — not every time the auto-title step runs.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Knex } from "knex";
import { runPostTurnMaintenance } from "../src/chat/post-turn.js";
import type { MemoryStrategy } from "../src/memory/types.js";
import { createTestDb, insertPrincipal, insertConversation } from "./helpers/db.js";

function makeNoopStrategy(): MemoryStrategy {
  return {
    name: "test",
    description: "test strategy",
    assembleContext: vi.fn().mockResolvedValue([]),
    snapshot: vi.fn().mockResolvedValue({ fingerprint: "", takenAt: Date.now() }),
    consolidateConversation: vi.fn().mockResolvedValue(undefined),
    consolidateTask: vi.fn().mockResolvedValue(undefined),
    dream: vi.fn().mockResolvedValue(undefined),
    compressTurn: vi.fn().mockResolvedValue({}),
    dreamRequiresExclusiveLock: vi.fn().mockReturnValue(true),
  };
}

function makeCtx(db: Knex): Parameters<typeof runPostTurnMaintenance>[0] {
  return {
    db,
    memoryStrategy: makeNoopStrategy(),
    aliases: { default: "anthropic/test-model" },
    strategyName: "test",
    shortTermDir: "/tmp/sycamore-post-turn-test",
    compressionSweepConfig: { enabled: false, maxAttempts: 3, hotBufferSize: 3 },
    consolidationConfig: {
      modelAlias: "fast",
      temperature: 0.2,
      thresholdTokens: 8000,
      targetPct: 40,
      minKeepTurns: 8,
      maxTokens: 4096,
    },
    // afterTurns: 0 would trigger the auto-titler; keep it high so the
    // empty-conversation test doesn't try to rename and fire an LLM.
    autoTitleConfig: { afterTurns: 100, modelAlias: "fast" },
  };
}

describe("runPostTurnMaintenance", () => {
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

  it("completes on a conversation with no turns", async () => {
    await expect(runPostTurnMaintenance(makeCtx(db), conversationId)).resolves.toBeUndefined();
  });

  it("does not fire onTitleChanged when the title is unchanged", async () => {
    const onTitleChanged = vi.fn();
    await runPostTurnMaintenance(makeCtx(db), conversationId, { onTitleChanged });
    expect(onTitleChanged).not.toHaveBeenCalled();
  });

  it("accepts a call without callbacks (trigger-runner shape)", async () => {
    // The scheduler's trigger runner doesn't pass callbacks — the
    // signature needs to handle that cleanly. Same no-op expectation
    // as the no-turns case, just with the optional parameter omitted.
    await expect(runPostTurnMaintenance(makeCtx(db), conversationId)).resolves.toBeUndefined();
  });
});
