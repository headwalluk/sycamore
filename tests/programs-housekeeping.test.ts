import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { randomUUID } from "node:crypto";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";
import { createProgram } from "../src/programs/queries.js";
import {
  pruneEphemeralConversations,
  pruneFinalizedMonologues,
  pruneTerminalPrograms,
} from "../src/programs/housekeeping.js";
import type { CreateProgramInput } from "../src/programs/types.js";

// A fixed clock so the 14/30-day windows are deterministic.
const NOW = "2026-07-04T00:00:00.000Z";
const OLD = "2026-06-01T00:00:00.000Z"; // > 14 and > 30 days before NOW
const RECENT = "2026-07-03T00:00:00.000Z"; // < 14 days before NOW

describe("deterministic programs/conversations housekeeping (M46.2)", () => {
  let db: Knex;
  let owner: string;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  /** Insert a program_runs row referencing a conversation; returns the run id. */
  async function insertRun(
    programId: string,
    conversationId: string | null,
    resultingTurnId: string | null = null,
  ): Promise<string> {
    const id = randomUUID();
    await db("program_runs").insert({
      id,
      program_id: programId,
      sequence: 1,
      status: "ok",
      started_at: OLD,
      conversation_id: conversationId,
      resulting_turn_id: resultingTurnId,
      created_at: OLD,
    });
    return id;
  }

  /** Insert a processed trigger_queue row whose turn landed in the given conversation. */
  async function insertDoneTrigger(
    conversationId: string,
    resultingTurnId: string,
  ): Promise<string> {
    const id = randomUUID();
    await db("trigger_queue").insert({
      id,
      kind: "cron",
      target_kind: "conversation",
      target_id: conversationId,
      payload: "{}",
      enqueued_at: OLD,
      not_before: OLD,
      status: "done",
      processed_at: OLD,
      resulting_turn_id: resultingTurnId,
    });
    return id;
  }

  function programInput(overrides: Partial<CreateProgramInput> = {}): CreateProgramInput {
    return {
      ownerPrincipalId: owner,
      name: "Test program",
      prompt: "Do the thing",
      modelAlias: "code",
      schedule: { kind: "interval", intervalSeconds: 3600 },
      ...overrides,
    };
  }

  // ── Ephemeral conversation prune ───────────────────────────────

  it("reaps an old ephemeral conversation, deletes its turns, and unlinks the run while keeping the run row", async () => {
    const convId = await insertConversation(db, owner, {
      metadata: JSON.stringify({ ephemeral: true }),
      updated_at: OLD,
      origin: "cron",
    });
    await insertTurn(db, convId, 0);
    const { id: programId } = await createProgram(db, programInput());
    const runId = await insertRun(programId, convId);

    const result = await pruneEphemeralConversations(db, {
      retentionDays: 14,
      dryRun: false,
      now: NOW,
    });

    expect(result).toMatchObject({
      eligible: 1,
      conversationsRemoved: 1,
      turnsRemoved: 1,
      runsUnlinked: 1,
      skipped: 0,
    });
    expect(await db("conversations").where("id", convId).first()).toBeUndefined();
    expect(await db("turns").where("conversation_id", convId).first()).toBeUndefined();
    // The run row survives as history; only its conversation link is nulled.
    const run = await db("program_runs").where("id", runId).first();
    expect(run).toBeDefined();
    expect(run.conversation_id).toBeNull();
  });

  it("reaps an ephemeral conversation whose turn is a run's resulting turn, keeping the run", async () => {
    // Every real program run records its resulting turn. With foreign keys
    // on, deleting that turn without clearing the link fails, which is how
    // this sweep silently skipped every thread on Zee.
    const convId = await insertConversation(db, owner, {
      metadata: JSON.stringify({ ephemeral: true }),
      updated_at: OLD,
      origin: "cron",
    });
    const turnId = await insertTurn(db, convId, 0);
    const { id: programId } = await createProgram(db, programInput());
    const runId = await insertRun(programId, convId, turnId);

    const result = await pruneEphemeralConversations(db, {
      retentionDays: 14,
      dryRun: false,
      now: NOW,
    });

    expect(result).toMatchObject({
      eligible: 1,
      conversationsRemoved: 1,
      turnsRemoved: 1,
      skipped: 0,
    });
    const run = await db("program_runs").where("id", runId).first();
    expect(run).toBeDefined();
    expect(run.conversation_id).toBeNull();
    expect(run.resulting_turn_id).toBeNull();
  });

  it("reaps a legacy silent-cron thread whose turn a trigger_queue row points at, keeping the queue row", async () => {
    const convId = await insertConversation(db, owner, {
      metadata: JSON.stringify({ ephemeral: true }),
      updated_at: OLD,
      origin: "cron",
    });
    const turnId = await insertTurn(db, convId, 0);
    const triggerId = await insertDoneTrigger(convId, turnId);

    const result = await pruneEphemeralConversations(db, {
      retentionDays: 14,
      dryRun: false,
      now: NOW,
    });

    expect(result).toMatchObject({ eligible: 1, conversationsRemoved: 1, skipped: 0 });
    const trigger = await db("trigger_queue").where("id", triggerId).first();
    expect(trigger).toBeDefined();
    expect(trigger.resulting_turn_id).toBeNull();
  });

  it("skips an ephemeral conversation whose turn created a program, keeping that provenance", async () => {
    const convId = await insertConversation(db, owner, {
      metadata: JSON.stringify({ ephemeral: true }),
      updated_at: OLD,
      origin: "cron",
    });
    const turnId = await insertTurn(db, convId, 0);
    await createProgram(db, programInput({ name: "Spawned", parentTurnId: turnId }));

    const result = await pruneEphemeralConversations(db, {
      retentionDays: 14,
      dryRun: false,
      now: NOW,
    });

    expect(result).toMatchObject({ eligible: 1, conversationsRemoved: 0, skipped: 1 });
    expect(await db("turns").where("id", turnId).first()).toBeDefined();
  });

  it("leaves an ephemeral conversation newer than the window untouched", async () => {
    const convId = await insertConversation(db, owner, {
      metadata: JSON.stringify({ ephemeral: true }),
      updated_at: RECENT,
    });

    const result = await pruneEphemeralConversations(db, {
      retentionDays: 14,
      dryRun: false,
      now: NOW,
    });

    expect(result.eligible).toBe(0);
    expect(await db("conversations").where("id", convId).first()).toBeDefined();
  });

  it("leaves an old NON-ephemeral conversation untouched", async () => {
    const convId = await insertConversation(db, owner, {
      metadata: "{}", // no ephemeral flag — a real chat thread
      updated_at: OLD,
    });

    const result = await pruneEphemeralConversations(db, {
      retentionDays: 14,
      dryRun: false,
      now: NOW,
    });

    expect(result.eligible).toBe(0);
    expect(await db("conversations").where("id", convId).first()).toBeDefined();
  });

  it("dry run counts the eligible ephemeral conversations but deletes nothing", async () => {
    const convId = await insertConversation(db, owner, {
      metadata: JSON.stringify({ ephemeral: true }),
      updated_at: OLD,
    });
    await insertTurn(db, convId, 0);

    const result = await pruneEphemeralConversations(db, {
      retentionDays: 14,
      dryRun: true,
      now: NOW,
    });

    expect(result.eligible).toBe(1);
    expect(result.conversationsRemoved).toBe(0);
    expect(await db("conversations").where("id", convId).first()).toBeDefined();
    expect(await db("turns").where("conversation_id", convId).first()).toBeDefined();
  });

  it("skips — never deletes — an ephemeral conversation still claimed as a program's parent", async () => {
    const convId = await insertConversation(db, owner, {
      metadata: JSON.stringify({ ephemeral: true }),
      updated_at: OLD,
    });
    // A program pointing at it as its parent conversation (should never happen for
    // a real iteration thread, but the guard must protect linkage if it does).
    await createProgram(db, programInput({ parentConversationId: convId }));

    const result = await pruneEphemeralConversations(db, {
      retentionDays: 14,
      dryRun: false,
      now: NOW,
    });

    expect(result.eligible).toBe(1);
    expect(result.conversationsRemoved).toBe(0);
    expect(result.skipped).toBe(1);
    expect(await db("conversations").where("id", convId).first()).toBeDefined();
  });

  // ── Terminal program prune ─────────────────────────────────────

  it("reaps an old terminal program and its run history", async () => {
    const { id } = await createProgram(db, programInput({ name: "done reminder" }));
    await db("programs").where("id", id).update({ status: "completed", updated_at: OLD });
    await insertRun(id, null);
    await insertRun(id, null);

    const result = await pruneTerminalPrograms(db, {
      retentionDays: 30,
      dryRun: false,
      now: NOW,
    });

    expect(result).toMatchObject({ eligible: 1, programsRemoved: 1, runsRemoved: 2 });
    expect(await db("programs").where("id", id).first()).toBeUndefined();
    expect(await db("program_runs").where("program_id", id).first()).toBeUndefined();
  });

  it("leaves an active program untouched however old", async () => {
    const { id } = await createProgram(db, programInput());
    await db("programs").where("id", id).update({ updated_at: OLD }); // still active

    const result = await pruneTerminalPrograms(db, {
      retentionDays: 30,
      dryRun: false,
      now: NOW,
    });

    expect(result.eligible).toBe(0);
    expect(await db("programs").where("id", id).first()).toBeDefined();
  });

  it("leaves a terminal program newer than the window untouched", async () => {
    const { id } = await createProgram(db, programInput());
    await db("programs").where("id", id).update({ status: "cancelled", updated_at: RECENT });

    const result = await pruneTerminalPrograms(db, {
      retentionDays: 30,
      dryRun: false,
      now: NOW,
    });

    expect(result.eligible).toBe(0);
    expect(await db("programs").where("id", id).first()).toBeDefined();
  });

  it("dry run counts eligible terminal programs but deletes nothing", async () => {
    const { id } = await createProgram(db, programInput());
    await db("programs").where("id", id).update({ status: "failed", updated_at: OLD });

    const result = await pruneTerminalPrograms(db, {
      retentionDays: 30,
      dryRun: true,
      now: NOW,
    });

    expect(result.eligible).toBe(1);
    expect(result.programsRemoved).toBe(0);
    expect(await db("programs").where("id", id).first()).toBeDefined();
  });
  // ── Finalised monologue prune (M50) ────────────────────────────

  async function insertMonologue(status: string, updatedAt: string): Promise<string> {
    return insertConversation(db, owner, {
      title: "Inner monologue 2026-06-01",
      origin: "monologue",
      metadata: JSON.stringify({ source: "monologue" }),
      status,
      updated_at: updatedAt,
    });
  }

  it("reaps a finalised monologue older than the window, with its turns, keeping the run rows", async () => {
    const convId = await insertMonologue("finalized", OLD);
    const turnId = await insertTurn(db, convId, 0);
    const { id: programId } = await createProgram(db, programInput());
    const runId = await insertRun(programId, convId, turnId);

    const result = await pruneFinalizedMonologues(db, {
      retentionDays: 30,
      dryRun: false,
      now: NOW,
    });

    expect(result).toMatchObject({
      eligible: 1,
      conversationsRemoved: 1,
      turnsRemoved: 1,
      runsUnlinked: 1,
      skipped: 0,
    });
    expect(await db("conversations").where("id", convId).first()).toBeUndefined();
    const run = await db("program_runs").where("id", runId).first();
    expect(run.conversation_id).toBeNull();
    expect(run.resulting_turn_id).toBeNull();
  });

  it("never reaps an open monologue, however old", async () => {
    const convId = await insertMonologue("active", OLD);
    const result = await pruneFinalizedMonologues(db, {
      retentionDays: 30,
      dryRun: false,
      now: NOW,
    });
    expect(result.eligible).toBe(0);
    expect(await db("conversations").where("id", convId).first()).toBeDefined();
  });

  it("keeps a finalised monologue that is still inside the window", async () => {
    const convId = await insertMonologue("finalized", RECENT);
    const result = await pruneFinalizedMonologues(db, {
      retentionDays: 30,
      dryRun: false,
      now: NOW,
    });
    expect(result.eligible).toBe(0);
    expect(await db("conversations").where("id", convId).first()).toBeDefined();
  });

  it("leaves finalised conversations that aren't monologues alone", async () => {
    const convId = await insertConversation(db, owner, {
      origin: "socket",
      status: "finalized",
      updated_at: OLD,
    });
    const result = await pruneFinalizedMonologues(db, {
      retentionDays: 30,
      dryRun: false,
      now: NOW,
    });
    expect(result.eligible).toBe(0);
    expect(await db("conversations").where("id", convId).first()).toBeDefined();
  });

  it("counts finalised monologues on a dry run without deleting them", async () => {
    const convId = await insertMonologue("finalized", OLD);
    await insertTurn(db, convId, 0);
    const result = await pruneFinalizedMonologues(db, {
      retentionDays: 30,
      dryRun: true,
      now: NOW,
    });
    expect(result).toMatchObject({ eligible: 1, conversationsRemoved: 0, turnsRemoved: 0 });
    expect(await db("conversations").where("id", convId).first()).toBeDefined();
    expect(await db("turns").where("conversation_id", convId).first()).toBeDefined();
  });
});
