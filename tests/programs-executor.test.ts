import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal } from "./helpers/db.js";
import {
  createProgram,
  getProgram,
  listProgramRuns,
  parseProgramRow,
} from "../src/programs/queries.js";
import { runProgramOnce, runDuePrograms, type IterationOutcome } from "../src/programs/executor.js";
import type { CreateProgramInput } from "../src/programs/types.js";

const T = "2026-06-26T12:00:00.000Z";

describe("program executor (M46.1)", () => {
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
      name: "P",
      prompt: "do the thing",
      modelAlias: "code",
      schedule: { kind: "interval", intervalSeconds: 3600 },
      nextRunAt: T,
      ...overrides,
    };
  }

  /** Deps that return a fixed outcome at a fixed clock T. */
  function deps(outcome: IterationOutcome) {
    return { runIteration: async () => outcome, now: () => T };
  }

  /** Create a program and run one iteration of it with the given outcome. */
  async function createAndRun(create: Partial<CreateProgramInput>, outcome: IterationOutcome) {
    const { id } = await createProgram(db, input(create));
    await runProgramOnce(db, parseProgramRow((await getProgram(db, id))!), deps(outcome));
    return id;
  }

  it("recurring success → records a run, reschedules, stays active, releases the lock", async () => {
    const id = await createAndRun({}, { status: "ok" });
    const p = await getProgram(db, id);
    expect(p!.status).toBe("active");
    expect(p!.running_since).toBeNull();
    expect(p!.run_count).toBe(1);
    expect(p!.last_status).toBe("ok");
    expect(p!.next_run_at).toBe("2026-06-26T13:00:00.000Z"); // T + 3600s
    const runs = await listProgramRuns(db, id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("ok");
  });

  it("a once program completes (terminal) and is unscheduled", async () => {
    const id = await createAndRun(
      { shape: "once", schedule: { kind: "once", runAt: T } },
      { status: "ok" },
    );
    const p = await getProgram(db, id);
    expect(p!.status).toBe("completed");
    expect(p!.completed_at).not.toBeNull();
    expect(p!.next_run_at).toBeNull();
  });

  it("directive.pause parks the program (queue-drain emptied)", async () => {
    const id = await createAndRun(
      { shape: "queue_drain" },
      { status: "ok", directive: { pause: true } },
    );
    const p = await getProgram(db, id);
    expect(p!.status).toBe("paused");
    expect(p!.next_run_at).toBeNull();
  });

  it("directive.complete completes even a recurring program", async () => {
    const id = await createAndRun({}, { status: "ok", directive: { complete: true } });
    expect((await getProgram(db, id))!.status).toBe("completed");
  });

  it("a failed iteration is recorded but the recurring program still reschedules", async () => {
    const id = await createAndRun({}, { status: "failed", error: "boom" });
    const p = await getProgram(db, id);
    expect(p!.last_status).toBe("failed");
    expect(p!.status).toBe("active");
    expect(p!.next_run_at).toBe("2026-06-26T13:00:00.000Z");
    expect((await listProgramRuns(db, id))[0].error).toBe("boom");
  });

  it("a thrown iteration is caught, recorded failed, and the lock is released", async () => {
    const { id } = await createProgram(db, input());
    await runProgramOnce(db, parseProgramRow((await getProgram(db, id))!), {
      runIteration: async () => {
        throw new Error("kaboom");
      },
      now: () => T,
    });
    const run = (await listProgramRuns(db, id))[0];
    expect(run.status).toBe("failed");
    expect(run.error).toBe("kaboom");
    expect((await getProgram(db, id))!.running_since).toBeNull();
  });

  it("directive.nextModel changes the effective model", async () => {
    const id = await createAndRun({}, { status: "failed", directive: { nextModel: "codemax" } });
    expect((await getProgram(db, id))!.model_alias).toBe("codemax");
  });

  it("directive.nextIntervalSeconds is a one-off gap override (configured schedule untouched)", async () => {
    const id = await createAndRun(
      { schedule: { kind: "interval", intervalSeconds: 3600 } },
      { status: "ok", directive: { nextIntervalSeconds: 60 } },
    );
    const p = await getProgram(db, id);
    expect(p!.next_run_at).toBe("2026-06-26T12:01:00.000Z"); // T + 60s, not T + 3600s
    expect(p!.interval_seconds).toBe(3600);
  });

  it("directive.vars merges into the control scratch", async () => {
    const id = await createAndRun(
      { vars: { a: 1 } },
      { status: "ok", directive: { vars: { b: 2 } } },
    );
    expect(parseProgramRow((await getProgram(db, id))!).vars).toEqual({ a: 1, b: 2 });
  });

  it("records usage / delivered / summary on the run row", async () => {
    const id = await createAndRun(
      {},
      {
        status: "ok",
        usage: { input: 5, output: 2 },
        delivered: true,
        summary: "sent",
      },
    );
    const run = (await listProgramRuns(db, id))[0];
    expect(JSON.parse(run.usage!)).toEqual({ input: 5, output: 2 });
    expect(run.delivered).toBe(1);
    expect(run.summary).toBe("sent");
  });

  it("an iteration that hit the tool-round cap blocks the program and stops scheduling", async () => {
    const id = await createAndRun({}, { status: "ok", hitToolRoundCap: true });
    const p = await getProgram(db, id);
    expect(p!.status).toBe("blocked");
    expect(p!.next_run_at).toBeNull(); // stopped — no re-run, no re-bill
    expect(p!.completed_at).toBeNull(); // blocked is recoverable, not terminal
    expect(p!.running_since).toBeNull(); // lock released
  });

  it("a cap-hit blocks even a once program (unfinished work beats completion)", async () => {
    const id = await createAndRun(
      { shape: "once", schedule: { kind: "once", runAt: T } },
      { status: "ok", hitToolRoundCap: true },
    );
    expect((await getProgram(db, id))!.status).toBe("blocked");
  });

  it("blocking on a cap-hit calls notifyOwnerBlocked with the reason", async () => {
    const calls: Array<{ programId: string; reason: string }> = [];
    const { id } = await createProgram(db, input());
    await runProgramOnce(db, parseProgramRow((await getProgram(db, id))!), {
      runIteration: async () => ({ status: "ok", hitToolRoundCap: true }),
      notifyOwnerBlocked: async (program, reason) => {
        calls.push({ programId: program.id, reason });
      },
      now: () => T,
    });
    expect(calls).toEqual([{ programId: id, reason: "tool_round_cap" }]);
  });

  it("a normal success does not call notifyOwnerBlocked", async () => {
    let notified = false;
    const { id } = await createProgram(db, input());
    await runProgramOnce(db, parseProgramRow((await getProgram(db, id))!), {
      runIteration: async () => ({ status: "ok" }),
      notifyOwnerBlocked: async () => {
        notified = true;
      },
      now: () => T,
    });
    expect(notified).toBe(false);
  });

  it("a notifyOwnerBlocked that throws does not break the block (block still applied)", async () => {
    const { id } = await createProgram(db, input());
    await runProgramOnce(db, parseProgramRow((await getProgram(db, id))!), {
      runIteration: async () => ({ status: "ok", hitToolRoundCap: true }),
      notifyOwnerBlocked: async () => {
        throw new Error("notify boom");
      },
      now: () => T,
    });
    // The block is the load-bearing action; a failed notice must not undo it.
    expect((await getProgram(db, id))!.status).toBe("blocked");
    expect((await getProgram(db, id))!.running_since).toBeNull();
  });

  it("runDuePrograms runs only due, active, not-running programs", async () => {
    const due = await createProgram(db, input({ nextRunAt: "2026-06-26T11:00:00.000Z" }));
    await createProgram(db, input({ nextRunAt: "2026-06-26T13:00:00.000Z" })); // future
    await createProgram(db, input({ status: "paused", nextRunAt: T })); // paused
    const ran = await runDuePrograms(db, deps({ status: "ok" }));
    expect(ran).toEqual([due.id]);
    expect((await getProgram(db, due.id))!.run_count).toBe(1);
  });
});
