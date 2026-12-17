import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Knex } from "knex";
import { Scheduler } from "../src/scheduler/index.js";
import { ConversationGate } from "../src/chat/conversation-gate.js";
import { queryPendingTriggers, hasInflightTurn } from "../src/scheduler/queries.js";
import { recoverInflightTriggers } from "../src/db/bootstrap.js";
import { DEFAULT_SCHEDULER_CONFIG } from "../src/scheduler/types.js";
import type { TriggerRunnerDeps } from "../src/scheduler/types.js";
import { ToolRegistry } from "../src/tools/registry.js";
import {
  createTestDb,
  insertPrincipal,
  insertConversation,
  insertTurn,
  insertTriggerQueueEntry,
} from "./helpers/db.js";

// ── trigger_queue migration ──────────────────────────────────────

describe("trigger_queue migration", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("creates the trigger_queue table", async () => {
    const exists = await db.schema.hasTable("trigger_queue");
    expect(exists).toBe(true);
  });

  it("has all expected columns", async () => {
    const cols = await db("trigger_queue").columnInfo();
    const names = Object.keys(cols);
    expect(names).toContain("id");
    expect(names).toContain("kind");
    expect(names).toContain("target_kind");
    expect(names).toContain("target_id");
    expect(names).toContain("payload");
    expect(names).toContain("enqueued_at");
    expect(names).toContain("not_before");
    expect(names).toContain("status");
    expect(names).toContain("picked_up_at");
    expect(names).toContain("processed_at");
    expect(names).toContain("attempts");
    expect(names).toContain("last_error");
    expect(names).toContain("resulting_turn_id");
  });

  it("defaults status to pending and attempts to 0", async () => {
    const principalId = await insertPrincipal(db);
    const convId = await insertConversation(db, principalId);
    const id = await insertTriggerQueueEntry(db, { target_id: convId });
    const row = await db("trigger_queue").where("id", id).first();
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
  });

  it("enforces FK on resulting_turn_id", async () => {
    await expect(
      insertTriggerQueueEntry(db, { resulting_turn_id: "nonexistent-turn" }),
    ).rejects.toThrow();
  });

  it("rolls back cleanly and can re-apply", async () => {
    await db.migrate.rollback();
    // Full rollback drops all tables (single batch in test mode).
    const exists = await db.schema.hasTable("trigger_queue");
    expect(exists).toBe(false);

    // Re-apply all migrations — trigger_queue comes back.
    await db.migrate.latest();
    const existsAgain = await db.schema.hasTable("trigger_queue");
    expect(existsAgain).toBe(true);
  });
});

// ── queryPendingTriggers ─────────────────────────────────────────

describe("queryPendingTriggers", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("returns pending triggers with not_before in the past", async () => {
    const past = "2020-01-01T00:00:00.000Z";
    await insertTriggerQueueEntry(db, { not_before: past, enqueued_at: past });

    const results = await queryPendingTriggers(db, new Date().toISOString(), 10);
    expect(results).toHaveLength(1);
  });

  it("excludes triggers with not_before in the future", async () => {
    const future = "2099-01-01T00:00:00.000Z";
    await insertTriggerQueueEntry(db, { not_before: future, enqueued_at: future });

    const results = await queryPendingTriggers(db, new Date().toISOString(), 10);
    expect(results).toHaveLength(0);
  });

  it("excludes non-pending triggers", async () => {
    const past = "2020-01-01T00:00:00.000Z";
    await insertTriggerQueueEntry(db, { not_before: past, enqueued_at: past, status: "done" });
    await insertTriggerQueueEntry(db, {
      not_before: past,
      enqueued_at: past,
      status: "processing",
    });

    const results = await queryPendingTriggers(db, new Date().toISOString(), 10);
    expect(results).toHaveLength(0);
  });

  it("orders by enqueued_at ascending (FIFO)", async () => {
    await insertTriggerQueueEntry(db, {
      id: "second",
      not_before: "2020-01-01T00:00:00.000Z",
      enqueued_at: "2020-01-02T00:00:00.000Z",
    });
    await insertTriggerQueueEntry(db, {
      id: "first",
      not_before: "2020-01-01T00:00:00.000Z",
      enqueued_at: "2020-01-01T00:00:00.000Z",
    });

    const results = await queryPendingTriggers(db, new Date().toISOString(), 10);
    expect(results[0].id).toBe("first");
    expect(results[1].id).toBe("second");
  });

  it("respects the limit parameter", async () => {
    const past = "2020-01-01T00:00:00.000Z";
    await insertTriggerQueueEntry(db, { not_before: past, enqueued_at: past });
    await insertTriggerQueueEntry(db, { not_before: past, enqueued_at: past });
    await insertTriggerQueueEntry(db, { not_before: past, enqueued_at: past });

    const results = await queryPendingTriggers(db, new Date().toISOString(), 2);
    expect(results).toHaveLength(2);
  });
});

// ── hasInflightTurn ──────────────────────────────────────────────

describe("hasInflightTurn", () => {
  let db: Knex;
  let conversationId: string;

  beforeEach(async () => {
    db = await createTestDb();
    const principalId = await insertPrincipal(db);
    conversationId = await insertConversation(db, principalId);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("returns true when a turn has completed_at = null", async () => {
    await insertTurn(db, conversationId, 1); // default: completed_at = null
    expect(await hasInflightTurn(db, conversationId)).toBe(true);
  });

  it("returns false when all turns are completed", async () => {
    await insertTurn(db, conversationId, 1, { completed_at: new Date().toISOString() });
    expect(await hasInflightTurn(db, conversationId)).toBe(false);
  });

  it("returns false when conversation has no turns", async () => {
    expect(await hasInflightTurn(db, conversationId)).toBe(false);
  });
});

// ── queryDueCrons ───────────────────────────────────────────────

// ── hasInflightHandlerExecution ─────────────────────────────────

// ── queryDueTasks ────────────────────────────────────────────────

// ── hasInflightIteration ─────────────────────────────────────────

// ── recoverInflightTriggers ──────────────────────────────────────

describe("recoverInflightTriggers", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("resets processing triggers to pending with attempts incremented", async () => {
    const id = await insertTriggerQueueEntry(db, {
      status: "processing",
      picked_up_at: new Date().toISOString(),
      attempts: 1,
    });

    const count = await recoverInflightTriggers(db);
    expect(count).toBe(1);

    const row = await db("trigger_queue").where("id", id).first();
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(2);
    expect(row.picked_up_at).toBeNull();
  });

  it("does not touch pending or done triggers", async () => {
    await insertTriggerQueueEntry(db, { status: "pending" });
    await insertTriggerQueueEntry(db, { status: "done" });

    const count = await recoverInflightTriggers(db);
    expect(count).toBe(0);
  });

  it("returns 0 on empty trigger_queue", async () => {
    const count = await recoverInflightTriggers(db);
    expect(count).toBe(0);
  });

  it("is idempotent", async () => {
    await insertTriggerQueueEntry(db, { status: "processing", attempts: 0 });

    const first = await recoverInflightTriggers(db);
    expect(first).toBe(1);

    const second = await recoverInflightTriggers(db);
    expect(second).toBe(0);
  });
});

// ── Scheduler ────────────────────────────────────────────────────

describe("Scheduler", () => {
  let db: Knex;
  let principalId: string;

  // Minimal deps with a no-op trigger runner.
  function makeDeps(overrides: Partial<TriggerRunnerDeps> = {}): TriggerRunnerDeps {
    return {
      db,
      memoryStrategy: {
        name: "test",
        description: "test strategy",
        assembleContext: vi.fn().mockResolvedValue([]),
        snapshot: vi.fn().mockResolvedValue({ fingerprint: "", takenAt: Date.now() }),
        consolidateConversation: vi.fn().mockResolvedValue(undefined),
        consolidateTask: vi.fn().mockResolvedValue(undefined),
        dream: vi.fn().mockResolvedValue(undefined),
        compressTurn: vi.fn().mockResolvedValue({}),
        dreamRequiresExclusiveLock: vi.fn().mockReturnValue(true),
      },
      aliases: { default: "anthropic/test-model" },
      getEnabledTools: () => [],
      defaultMaxTokens: 1024,
      principalId,
      toolRegistry: new ToolRegistry("test"),
      strategyName: "test",
      shortTermDir: "/tmp/sycamore-test/short-term",
      compressionSweepConfig: {
        enabled: false,
        maxAttempts: 3,
        hotBufferSize: 3,
      },
      consolidationConfig: {
        modelAlias: "fast",
        temperature: 0.2,
        thresholdTokens: 8000,
        targetPct: 40,
        minKeepTurns: 8,
        maxTokens: 4096,
      },
      autoTitleConfig: {
        afterTurns: 6,
        modelAlias: "fast",
      },
      ...overrides,
    };
  }

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("starts and stops cleanly", async () => {
    const scheduler = new Scheduler(
      { db, triggerRunnerDeps: makeDeps() },
      { ...DEFAULT_SCHEDULER_CONFIG, fallbackTickSeconds: 300 },
    );

    scheduler.start();
    await scheduler.stop();
    // No assertion needed — if it throws, the test fails.
  });

  it("signal() does not throw when scheduler is not started", () => {
    const scheduler = new Scheduler(
      { db, triggerRunnerDeps: makeDeps() },
      DEFAULT_SCHEDULER_CONFIG,
    );

    // signal() before start() — should not throw.
    expect(() => scheduler.signal()).not.toThrow();
  });

  it("leaves a conversation trigger queued while a chat turn holds that conversation", async () => {
    const conversationGate = new ConversationGate();
    const convId = await insertConversation(db, principalId);
    const past = new Date(Date.now() - 1000).toISOString();
    const triggerId = await insertTriggerQueueEntry(db, {
      target_id: convId,
      not_before: past,
      enqueued_at: past,
    });
    let releaseChat: () => void = () => {};
    const chatTurn = conversationGate.run(
      convId,
      () =>
        new Promise<void>((resolve) => {
          releaseChat = resolve;
        }),
    );

    const scheduler = new Scheduler(
      { db, triggerRunnerDeps: makeDeps(), conversationGate },
      { ...DEFAULT_SCHEDULER_CONFIG, fallbackTickSeconds: 300 },
    );
    scheduler.start();
    scheduler.signal();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const row = await db("trigger_queue").where("id", triggerId).first();
    expect(row.status).toBe("pending");

    releaseChat();
    await chatTurn;
    await scheduler.stop();
  });

  it("gets its capacity back after claiming a trigger fails", async () => {
    const convId = await insertConversation(db, principalId);
    const past = new Date(Date.now() - 1000).toISOString();
    const triggerId = await insertTriggerQueueEntry(db, {
      target_id: convId,
      not_before: past,
      enqueued_at: past,
    });

    // The first claim (an update to trigger_queue) throws, as a locked or
    // briefly unavailable database would; everything after works.
    let isClaimFailing = true;
    const flakyDb = new Proxy(db, {
      apply(target, thisArg, args: Parameters<Knex>) {
        const builder = Reflect.apply(target, thisArg, args) as Knex.QueryBuilder;
        if (args[0] !== "trigger_queue" || !isClaimFailing) return builder;
        const realUpdate = builder.update.bind(builder);
        builder.update = ((...updateArgs: Parameters<typeof realUpdate>) => {
          if (isClaimFailing) {
            isClaimFailing = false;
            return Promise.reject(new Error("database is locked"));
          }
          return realUpdate(...updateArgs);
        }) as typeof builder.update;
        return builder;
      },
    });

    const scheduler = new Scheduler(
      { db: flakyDb, triggerRunnerDeps: makeDeps() },
      { ...DEFAULT_SCHEDULER_CONFIG, maxConcurrentRuns: 1, fallbackTickSeconds: 300 },
    );
    scheduler.start();
    scheduler.signal();
    await vi.waitFor(() => expect(isClaimFailing).toBe(false));

    // With the one slot leaked, nothing more would ever be dispatched.
    scheduler.signal();
    await vi.waitFor(async () => {
      const row = await db("trigger_queue").where("id", triggerId).first();
      expect(row.status).not.toBe("pending");
    });
    await scheduler.stop();
  });

  it("waits for a claim in progress when stopped, and hands the trigger back unstarted", async () => {
    const convId = await insertConversation(db, principalId);
    const past = new Date(Date.now() - 1000).toISOString();
    const triggerId = await insertTriggerQueueEntry(db, {
      target_id: convId,
      not_before: past,
      enqueued_at: past,
    });

    // Hold the claim after it has reached the database, until released.
    let isClaiming = false;
    let releaseClaim: () => void = () => {};
    const claimHeld = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    const slowDb = new Proxy(db, {
      apply(target, thisArg, args: Parameters<Knex>) {
        const builder = Reflect.apply(target, thisArg, args) as Knex.QueryBuilder;
        if (args[0] !== "trigger_queue" || isClaiming) return builder;
        const realUpdate = builder.update.bind(builder);
        builder.update = (async (...updateArgs: Parameters<typeof realUpdate>) => {
          isClaiming = true;
          const claimed: unknown = await realUpdate(...updateArgs);
          await claimHeld;
          return claimed;
        }) as unknown as typeof builder.update;
        return builder;
      },
    });
    const scheduler = new Scheduler(
      { db: slowDb, triggerRunnerDeps: makeDeps() },
      { ...DEFAULT_SCHEDULER_CONFIG, fallbackTickSeconds: 300 },
    );
    scheduler.start();
    scheduler.signal();
    await vi.waitFor(() => expect(isClaiming).toBe(true));

    let isStopped = false;
    const stopping = scheduler.stop().then(() => {
      isStopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(isStopped).toBe(false);

    releaseClaim();
    await stopping;
    const row = await db("trigger_queue").where("id", triggerId).first();
    expect(row).toMatchObject({ status: "pending", picked_up_at: null, attempts: 0 });
    expect(await db("turns").where("conversation_id", convId)).toHaveLength(0);
  });

  it("stop() is safe to call multiple times", async () => {
    const scheduler = new Scheduler(
      { db, triggerRunnerDeps: makeDeps() },
      { ...DEFAULT_SCHEDULER_CONFIG, fallbackTickSeconds: 300 },
    );

    scheduler.start();
    await scheduler.stop();
    await scheduler.stop(); // idempotent
  });
});

// ── TOML scheduler config ────────────────────────────────────────

describe("TOML scheduler config", () => {
  // Import dynamically to avoid side-effect issues with the config module.
  it("parses scheduler section from TOML", async () => {
    const { parseTomlConfig } = await import("../src/config/toml.js");
    const result = parseTomlConfig(`
[scheduler]
max_concurrent_runs = 8
fallback_tick_seconds = 30
trigger_retry_limit = 5
`);

    expect(result.scheduler.max_concurrent_runs).toBe(8);
    expect(result.scheduler.fallback_tick_seconds).toBe(30);
    expect(result.scheduler.trigger_retry_limit).toBe(5);
  });

  it("defaults to empty scheduler config when section is missing", async () => {
    const { parseTomlConfig } = await import("../src/config/toml.js");
    const result = parseTomlConfig("");
    expect(result.scheduler).toEqual({});
  });
});
