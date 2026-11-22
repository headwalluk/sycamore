import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal } from "./helpers/db.js";
import {
  createProgram,
  getProgram,
  listPrograms,
  queryDuePrograms,
  updateProgram,
  updateProgramStatus,
  updateProgramNextRun,
  markProgramRunning,
  clearProgramRunning,
  setProgramModel,
  patchProgramVars,
  patchProgramMetadata,
  recordRun,
  getProgramRun,
  listProgramRuns,
  nextRunSequence,
  parseProgramRow,
} from "../src/programs/queries.js";
import type { CreateProgramInput, ProgramSchedule } from "../src/programs/types.js";

describe("programs data layer (M46.1)", () => {
  let db: Knex;
  let owner: string;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  /** Minimal create input with sensible test defaults; override per test. */
  function input(overrides: Partial<CreateProgramInput> = {}): CreateProgramInput {
    return {
      ownerPrincipalId: owner,
      name: "Test program",
      prompt: "Do the thing",
      modelAlias: "code",
      schedule: { kind: "interval", intervalSeconds: 3600 },
      ...overrides,
    };
  }

  it("creates the programs + program_runs tables", async () => {
    expect(await db.schema.hasTable("programs")).toBe(true);
    expect(await db.schema.hasTable("program_runs")).toBe(true);
  });

  it("creates a program with defaults and reads it back", async () => {
    const { id } = await createProgram(db, input());
    const row = await getProgram(db, id);
    expect(row).not.toBeNull();
    expect(row!.name).toBe("Test program");
    expect(row!.owner_principal_id).toBe(owner);
    // Defaults
    expect(row!.shape).toBe("recurring");
    expect(row!.status).toBe("active");
    expect(row!.delivery_mode).toBe("auto");
    expect(row!.max_iteration_seconds).toBe(600);
    expect(row!.max_tool_rounds).toBeNull(); // null = use the program default cap
    expect(row!.run_count).toBe(0);
    expect(row!.allowed_tools).toBeNull(); // null = use the global default tools
    expect(row!.vars).toBe("{}");
    expect(row!.metadata).toBe("{}");
    expect(row!.running_since).toBeNull();
    expect(row!.completed_at).toBeNull();
  });

  it("returns null for an unknown program id", async () => {
    expect(await getProgram(db, "nope")).toBeNull();
  });

  it("serialises allowed_tools / vars / metadata as JSON", async () => {
    const { id } = await createProgram(
      db,
      input({
        allowedTools: ["web_fetch", "file_read"],
        vars: { retries: 2 },
        metadata: { src: "chat" },
      }),
    );
    const row = await getProgram(db, id);
    expect(parseProgramRow(row!).allowedTools).toEqual(["web_fetch", "file_read"]);
    expect(JSON.parse(row!.vars)).toEqual({ retries: 2 });
    expect(JSON.parse(row!.metadata)).toEqual({ src: "chat" });
  });

  it("round-trips an explicit max_tool_rounds through create, parse, update, and clear", async () => {
    const { id } = await createProgram(db, input({ maxToolRounds: 100 }));
    expect((await getProgram(db, id))!.max_tool_rounds).toBe(100);
    expect(parseProgramRow((await getProgram(db, id))!).maxToolRounds).toBe(100);

    await updateProgram(db, id, { maxToolRounds: 175 });
    expect((await getProgram(db, id))!.max_tool_rounds).toBe(175);

    // null clears the override back to the default.
    await updateProgram(db, id, { maxToolRounds: null });
    expect((await getProgram(db, id))!.max_tool_rounds).toBeNull();
  });

  describe("schedule tagged union round-trips", () => {
    const cases: ProgramSchedule[] = [
      { kind: "interval", intervalSeconds: 900 },
      { kind: "cron", cronExpression: "0 7 * * *", timezone: "Europe/London" },
      { kind: "once", runAt: "2026-07-01T09:30:00.000Z" },
    ];

    for (const schedule of cases) {
      it(`stores + reconstructs a ${schedule.kind} schedule`, async () => {
        const { id } = await createProgram(db, input({ schedule }));
        const row = await getProgram(db, id);
        // Only the active kind's columns are populated.
        expect(row!.schedule_kind).toBe(schedule.kind);
        if (schedule.kind === "interval") {
          expect(row!.interval_seconds).toBe(900);
          expect(row!.cron_expression).toBeNull();
          expect(row!.run_at).toBeNull();
        } else if (schedule.kind === "cron") {
          expect(row!.cron_expression).toBe("0 7 * * *");
          expect(row!.timezone).toBe("Europe/London");
          expect(row!.interval_seconds).toBeNull();
        } else {
          expect(row!.run_at).toBe("2026-07-01T09:30:00.000Z");
          expect(row!.interval_seconds).toBeNull();
        }
        // parseProgramRow reconstructs the exact union.
        expect(parseProgramRow(row!).schedule).toEqual(schedule);
      });
    }
  });

  it("parseProgramRow parses JSON columns into the domain object", async () => {
    const { id } = await createProgram(
      db,
      input({
        allowedTools: ["shell_exec"],
        vars: { phase: "research" },
        workspacePath: "~/Projects/x",
      }),
    );
    const program = parseProgramRow((await getProgram(db, id))!);
    expect(program.allowedTools).toEqual(["shell_exec"]);
    expect(program.vars).toEqual({ phase: "research" });
    expect(program.workspacePath).toBe("~/Projects/x");
    expect(program.modelAlias).toBe("code");
  });

  describe("listPrograms", () => {
    it("filters by status, shape, and owner, newest-first", async () => {
      const other = await insertPrincipal(db);
      const a = await createProgram(db, input({ name: "A", shape: "recurring", status: "active" }));
      const b = await createProgram(
        db,
        input({ name: "B", shape: "queue_drain", status: "paused" }),
      );
      await createProgram(db, input({ name: "C", ownerPrincipalId: other }));

      const mine = await listPrograms(db, { ownerPrincipalId: owner });
      expect(mine.map((p) => p.id).sort()).toEqual([a.id, b.id].sort());

      const active = await listPrograms(db, { status: ["active"] });
      expect(active.map((p) => p.id)).toContain(a.id);
      expect(active.map((p) => p.id)).not.toContain(b.id);

      const drains = await listPrograms(db, { shape: ["queue_drain"] });
      expect(drains.map((p) => p.id)).toEqual([b.id]);
    });

    it("caps the limit", async () => {
      for (let i = 0; i < 5; i++) await createProgram(db, input({ name: `p${i}` }));
      expect((await listPrograms(db, { limit: 3 })).length).toBe(3);
    });
  });

  describe("queryDuePrograms", () => {
    const NOW = "2026-06-26T12:00:00.000Z";

    it("returns active, not-running, due programs ordered by next_run_at", async () => {
      const due1 = await createProgram(db, input({ nextRunAt: "2026-06-26T10:00:00.000Z" }));
      const due2 = await createProgram(db, input({ nextRunAt: "2026-06-26T11:00:00.000Z" }));
      await createProgram(db, input({ nextRunAt: "2026-06-26T13:00:00.000Z" })); // future
      await createProgram(db, input({ nextRunAt: null })); // unscheduled
      const paused = await createProgram(db, input({ status: "paused", nextRunAt: NOW }));
      const running = await createProgram(db, input({ nextRunAt: NOW }));
      await markProgramRunning(db, running.id);

      const due = await queryDuePrograms(db, NOW, 10);
      expect(due.map((p) => p.id)).toEqual([due1.id, due2.id]); // oldest-due first
      expect(due.map((p) => p.id)).not.toContain(paused.id);
      expect(due.map((p) => p.id)).not.toContain(running.id);
    });
  });

  describe("lifecycle updates", () => {
    it("sets completed_at when moving to a terminal status, not otherwise", async () => {
      const { id } = await createProgram(db, input());
      await updateProgramStatus(db, id, "paused");
      expect((await getProgram(db, id))!.completed_at).toBeNull();
      await updateProgramStatus(db, id, "completed");
      const row = await getProgram(db, id);
      expect(row!.status).toBe("completed");
      expect(row!.completed_at).not.toBeNull();
    });

    it("sets and clears the single-flight running lock", async () => {
      const { id } = await createProgram(db, input());
      await markProgramRunning(db, id, "2026-06-26T12:00:00.000Z");
      expect((await getProgram(db, id))!.running_since).toBe("2026-06-26T12:00:00.000Z");
      await clearProgramRunning(db, id);
      expect((await getProgram(db, id))!.running_since).toBeNull();
    });

    it("updates next_run_at and the effective model", async () => {
      const { id } = await createProgram(db, input());
      await updateProgramNextRun(db, id, "2026-06-27T07:00:00.000Z");
      await setProgramModel(db, id, "codemax");
      const row = await getProgram(db, id);
      expect(row!.next_run_at).toBe("2026-06-27T07:00:00.000Z");
      expect(row!.model_alias).toBe("codemax");
    });

    it("merges (not overwrites) vars and metadata", async () => {
      const { id } = await createProgram(db, input({ vars: { a: 1 }, metadata: { x: 1 } }));
      await patchProgramVars(db, id, (cur) => ({ ...cur, b: 2 }));
      await patchProgramMetadata(db, id, (cur) => ({ ...cur, y: 2 }));
      const program = parseProgramRow((await getProgram(db, id))!);
      expect(program.vars).toEqual({ a: 1, b: 2 });
      expect(program.metadata).toEqual({ x: 1, y: 2 });
    });
  });

  describe("recordRun + history", () => {
    it("records runs with monotonic sequence and bumps program counters", async () => {
      const { id } = await createProgram(db, input());

      const run1 = await recordRun(db, {
        programId: id,
        status: "ok",
        startedAt: "2026-06-26T07:00:00.000Z",
        endedAt: "2026-06-26T07:01:00.000Z",
        modelAlias: "code",
        usage: { input: 1000, output: 200 },
        delivered: true,
        summary: "digest sent",
      });
      const run2 = await recordRun(db, {
        programId: id,
        status: "failed",
        startedAt: "2026-06-26T08:00:00.000Z",
        error: "provider 500",
      });

      const r1 = await getProgramRun(db, run1);
      const r2 = await getProgramRun(db, run2);
      expect(r1!.sequence).toBe(1);
      expect(r2!.sequence).toBe(2);
      expect(JSON.parse(r1!.usage!)).toEqual({ input: 1000, output: 200 });
      expect(r1!.delivered).toBe(1);
      expect(r2!.delivered).toBeNull();
      expect(r2!.status).toBe("failed");
      expect(r2!.error).toBe("provider 500");

      // Program counters reflect the latest run.
      const prog = await getProgram(db, id);
      expect(prog!.run_count).toBe(2);
      expect(prog!.last_status).toBe("failed");
      expect(prog!.last_run_at).toBe("2026-06-26T08:00:00.000Z");

      // History is newest-first.
      const runs = await listProgramRuns(db, id);
      expect(runs.map((r) => r.sequence)).toEqual([2, 1]);

      // nextRunSequence continues the count.
      expect(await nextRunSequence(db, id)).toBe(3);
    });

    it("records a skipped (overrun) run", async () => {
      const { id } = await createProgram(db, input());
      const skip = await recordRun(db, {
        programId: id,
        status: "skipped",
        startedAt: "2026-06-26T07:00:00.000Z",
        error: "overrun: previous iteration still running",
      });
      expect((await getProgramRun(db, skip))!.status).toBe("skipped");
      expect((await getProgram(db, id))!.last_status).toBe("skipped");
    });
  });
});
