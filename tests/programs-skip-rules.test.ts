import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal } from "./helpers/db.js";
import {
  createProgram,
  getProgram,
  listProgramRuns,
  parseProgramRow,
} from "../src/programs/queries.js";
import { runProgramOnce } from "../src/programs/executor.js";
import { evaluateSkip, resolveSkipWhenNoNotes, SKIP_REASONS } from "../src/programs/skip.js";
import { insertSelfNote } from "../src/monologue/notes.js";
import type { CreateProgramInput } from "../src/programs/types.js";

const T = "2026-09-28T12:00:00.000Z";

describe("program skip rules (M50.1)", () => {
  let db: Knex;
  let owner: string;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  function input(overrides: Partial<CreateProgramInput> = {}): CreateProgramInput {
    return {
      ownerPrincipalId: owner,
      name: "reflect",
      prompt: "reflect on your notes",
      modelAlias: "fast",
      schedule: { kind: "interval", intervalSeconds: 3600 },
      nextRunAt: T,
      ...overrides,
    };
  }

  async function createParsed(overrides: Partial<CreateProgramInput> = {}) {
    const { id } = await createProgram(db, input(overrides));
    return parseProgramRow((await getProgram(db, id))!);
  }

  async function addNote(): Promise<void> {
    await insertSelfNote(db, {
      text: "something worth remembering",
      sourceConversationId: null,
      sourceContactId: null,
    });
  }

  it("skip_when_no_notes defaults on for monologue programs and off for ephemeral ones", () => {
    expect(resolveSkipWhenNoNotes({ skipWhenNoNotes: null, conversationMode: "monologue" })).toBe(
      true,
    );
    expect(resolveSkipWhenNoNotes({ skipWhenNoNotes: null, conversationMode: "ephemeral" })).toBe(
      false,
    );
  });

  it("an explicit skip_when_no_notes wins over the conversation-mode default", () => {
    expect(resolveSkipWhenNoNotes({ skipWhenNoNotes: false, conversationMode: "monologue" })).toBe(
      false,
    );
    expect(resolveSkipWhenNoNotes({ skipWhenNoNotes: true, conversationMode: "ephemeral" })).toBe(
      true,
    );
  });

  it("evaluateSkip skips only when the rule is on and no notes are waiting", async () => {
    const monologue = { skipWhenNoNotes: null, conversationMode: "monologue" as const };
    const feed = { skipWhenNoNotes: false, conversationMode: "monologue" as const };

    expect(await evaluateSkip(db, monologue)).toEqual({
      skip: true,
      reason: SKIP_REASONS.NO_UNREAD_NOTES,
    });
    expect(await evaluateSkip(db, feed)).toEqual({ skip: false });

    await addNote();
    expect(await evaluateSkip(db, monologue)).toEqual({ skip: false });
  });

  it("a skipped run records a skipped run, never calls the model, and reschedules", async () => {
    const program = await createParsed({ conversationMode: "monologue", deliveryMode: "silent" });
    let modelCalls = 0;
    const result = await runProgramOnce(db, program, {
      runIteration: async () => {
        modelCalls += 1;
        return { status: "ok" };
      },
      now: () => T,
    });

    expect(result).toBe("skipped");
    expect(modelCalls).toBe(0);
    const row = await getProgram(db, program.id);
    expect(row!.status).toBe("active");
    expect(row!.running_since).toBeNull();
    expect(row!.last_status).toBe("skipped");
    expect(row!.next_run_at).toBe("2026-09-28T13:00:00.000Z"); // T + 3600s, as if it had run
    const runs = await listProgramRuns(db, program.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("skipped");
    expect(runs[0].summary).toBe(SKIP_REASONS.NO_UNREAD_NOTES);
    expect(Boolean(runs[0].daydream)).toBe(false);
  });

  it("with [monologue] off, a monologue program isn't skipped, so its run fails loudly", async () => {
    const program = await createParsed({ conversationMode: "monologue", deliveryMode: "silent" });
    let modelCalls = 0;
    const result = await runProgramOnce(db, program, {
      runIteration: async () => {
        modelCalls += 1;
        return { status: "failed", error: "the inner monologue is off" };
      },
      now: () => T,
      isMonologueEnabled: () => false,
    });
    expect(result).toBe("ran");
    expect(modelCalls).toBe(1);
    expect((await listProgramRuns(db, program.id))[0].status).toBe("failed");
  });

  it("a program with notes waiting runs as normal", async () => {
    const program = await createParsed({ conversationMode: "monologue", deliveryMode: "silent" });
    await addNote();
    const result = await runProgramOnce(db, program, {
      runIteration: async () => ({ status: "ok" }),
      now: () => T,
    });
    expect(result).toBe("ran");
    const runs = await listProgramRuns(db, program.id);
    expect(runs[0].status).toBe("ok");
  });

  it("a skip rule applies to a cron program as well as an interval one", async () => {
    const program = await createParsed({
      skipWhenNoNotes: true,
      schedule: { kind: "cron", cronExpression: "0 * * * *", timezone: "UTC" },
    });
    const result = await runProgramOnce(db, program, {
      runIteration: async () => ({ status: "ok" }),
      now: () => T,
    });
    expect(result).toBe("skipped");
    expect((await getProgram(db, program.id))!.next_run_at).not.toBeNull();
  });

  it("a skipped once program completes, since its moment has passed", async () => {
    const program = await createParsed({
      skipWhenNoNotes: true,
      shape: "once",
      schedule: { kind: "once", runAt: T },
    });
    await runProgramOnce(db, program, {
      runIteration: async () => ({ status: "ok" }),
      now: () => T,
    });
    const row = await getProgram(db, program.id);
    expect(row!.status).toBe("completed");
    expect(row!.next_run_at).toBeNull();
  });

  it("a daydream run is tagged on the recorded run, whether it ran or skipped", async () => {
    const reflect = await createParsed({
      conversationMode: "monologue",
      deliveryMode: "silent",
      schedule: { kind: "daydream" },
      nextRunAt: null,
    });
    const feed = await createParsed({
      conversationMode: "monologue",
      deliveryMode: "silent",
      skipWhenNoNotes: false,
      schedule: { kind: "daydream" },
      nextRunAt: null,
    });
    const deps = { runIteration: async () => ({ status: "ok" as const }), now: () => T };

    expect(await runProgramOnce(db, reflect, deps, { daydream: true })).toBe("skipped");
    expect(await runProgramOnce(db, feed, deps, { daydream: true })).toBe("ran");

    const reflectRuns = await listProgramRuns(db, reflect.id);
    const feedRuns = await listProgramRuns(db, feed.id);
    expect(Boolean(reflectRuns[0].daydream)).toBe(true);
    expect(Boolean(feedRuns[0].daydream)).toBe(true);
    expect((await getProgram(db, feed.id))!.next_run_at).toBeNull();
  });
});
