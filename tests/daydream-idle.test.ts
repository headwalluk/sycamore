import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertConversation, insertPrincipal, insertTurn } from "./helpers/db.js";
import { hasBeenIdleFor, lastHumanActivityAt } from "../src/daydream/idle.js";

const NOW = "2026-09-28T12:00:00.000Z";
const IDLE_MINUTES = 20;

describe("daydream idle tracking (M50.1)", () => {
  let db: Knex;
  let conversationId: string;

  beforeEach(async () => {
    db = await createTestDb();
    const principal = await insertPrincipal(db);
    conversationId = await insertConversation(db, principal);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("an agent nobody has talked to has no last activity and counts as idle", async () => {
    expect(await lastHumanActivityAt(db)).toBeNull();
    expect(await hasBeenIdleFor(db, IDLE_MINUTES, NOW)).toBe(true);
  });

  it("last activity is the end of the most recent human turn", async () => {
    await insertTurn(db, conversationId, 1, {
      created_at: "2026-09-28T11:00:00.000Z",
      completed_at: "2026-09-28T11:01:00.000Z",
    });
    await insertTurn(db, conversationId, 2, {
      created_at: "2026-09-28T11:30:00.000Z",
      completed_at: "2026-09-28T11:32:00.000Z",
    });
    expect(await lastHumanActivityAt(db)).toBe("2026-09-28T11:32:00.000Z");
  });

  it("an unfinished human turn counts from its start", async () => {
    await insertTurn(db, conversationId, 1, { created_at: "2026-09-28T11:50:00.000Z" });
    expect(await lastHumanActivityAt(db)).toBe("2026-09-28T11:50:00.000Z");
  });

  it("program, cron, event and task-report turns are not human activity", async () => {
    await insertTurn(db, conversationId, 1, {
      created_at: "2026-09-28T10:00:00.000Z",
      completed_at: "2026-09-28T10:01:00.000Z",
    });
    const machineKinds = ["program", "cron", "event", "task_report"];
    let sequence = 2;
    for (const kind of machineKinds) {
      await insertTurn(db, conversationId, sequence, {
        trigger_kind: kind,
        trigger: JSON.stringify({ kind }),
        created_at: "2026-09-28T11:55:00.000Z",
        completed_at: "2026-09-28T11:56:00.000Z",
      });
      sequence += 1;
    }
    expect(await lastHumanActivityAt(db)).toBe("2026-09-28T10:01:00.000Z");
    expect(await hasBeenIdleFor(db, IDLE_MINUTES, NOW)).toBe(true);
  });

  it("the agent is idle only once idle_minutes have passed since the last human turn", async () => {
    await insertTurn(db, conversationId, 1, {
      created_at: "2026-09-28T11:40:00.000Z",
      completed_at: "2026-09-28T11:41:00.000Z",
    });
    expect(await hasBeenIdleFor(db, IDLE_MINUTES, "2026-09-28T11:59:59.000Z")).toBe(false);
    expect(await hasBeenIdleFor(db, IDLE_MINUTES, "2026-09-28T12:01:00.000Z")).toBe(true);
  });
});
