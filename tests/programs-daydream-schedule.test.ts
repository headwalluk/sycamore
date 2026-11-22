import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal } from "./helpers/db.js";
import {
  programCreateTool,
  programShowTool,
  programUpdateTool,
} from "../src/programs/management-tools.js";
import {
  createProgram,
  getProgram,
  listProgramRuns,
  parseProgramRow,
  recordRun,
} from "../src/programs/queries.js";
import { runProgramOnce } from "../src/programs/executor.js";
import { computeNextRunAt } from "../src/programs/schedule.js";
import { recomputeNextRun } from "../src/programs/operations.js";
import type { ToolContext } from "../src/tools/types.js";

const T = "2026-09-28T12:00:00.000Z";

function ctxFor(db: Knex, principalId: string): ToolContext {
  return { env: "test", flow: "conversation", db, principalId };
}

describe("the daydream schedule kind (M50.1)", () => {
  let db: Knex;
  let owner: string;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("program_create with daydream: true stores a daydream schedule with no next run", async () => {
    const res = await programCreateTool.handler(
      { name: "reflect", prompt: "reflect on your notes", daydream: true },
      ctxFor(db, owner),
    );
    expect(res.success).toBe(true);
    expect(res.content.shape).toBe("recurring");
    expect(res.content.timing_summary).toBe("daydream");
    expect(res.content.next_run_at).toBeNull();

    const row = await getProgram(db, res.content.program_id);
    expect(row!.schedule_kind).toBe("daydream");
    expect(row!.interval_seconds).toBeNull();
    expect(row!.cron_expression).toBeNull();
    expect(row!.run_at).toBeNull();
    expect(row!.next_run_at).toBeNull();
    expect(parseProgramRow(row!).schedule).toEqual({ kind: "daydream" });
  });

  it("program_create refuses daydream alongside another timing input", async () => {
    const res = await programCreateTool.handler(
      { name: "x", prompt: "y", daydream: true, cadence_seconds: 3600 },
      ctxFor(db, owner),
    );
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe("INVALID_TIMING");
  });

  it("program_create treats daydream: false as no timing input", async () => {
    const res = await programCreateTool.handler(
      { name: "x", prompt: "y", daydream: false },
      ctxFor(db, owner),
    );
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe("INVALID_TIMING");
  });

  it("program_create stores an explicit skip_when_no_notes, and null when omitted", async () => {
    const explicit = await programCreateTool.handler(
      { name: "feed", prompt: "check the feed", daydream: true, skip_when_no_notes: false },
      ctxFor(db, owner),
    );
    const omitted = await programCreateTool.handler(
      { name: "reflect", prompt: "reflect", daydream: true },
      ctxFor(db, owner),
    );
    const explicitRow = await getProgram(db, explicit.content.program_id);
    const omittedRow = await getProgram(db, omitted.content.program_id);
    expect(parseProgramRow(explicitRow!).skipWhenNoNotes).toBe(false);
    expect(parseProgramRow(omittedRow!).skipWhenNoNotes).toBeNull();

    const shown = await programShowTool.handler(
      { id: explicit.content.program_id },
      ctxFor(db, owner),
    );
    expect(shown.content.skip_when_no_notes).toBe(false);
    expect(shown.content.timing).toBe("daydream");
  });

  it("program_update retimes an active program to daydream and clears its next run", async () => {
    const created = await programCreateTool.handler(
      { name: "hourly", prompt: "y", cadence_seconds: 3600 },
      ctxFor(db, owner),
    );
    const id = created.content.program_id;
    expect((await getProgram(db, id))!.next_run_at).not.toBeNull();

    const res = await programUpdateTool.handler({ id, daydream: true }, ctxFor(db, owner));
    expect(res.success).toBe(true);
    expect(res.content.timing).toBe("daydream");
    expect(res.content.updated_fields).toContain("timing");

    const row = await getProgram(db, id);
    expect(row!.schedule_kind).toBe("daydream");
    expect(row!.interval_seconds).toBeNull();
    expect(row!.next_run_at).toBeNull();
  });

  it("program_update retimes a daydream program back onto a cadence, which schedules it", async () => {
    const created = await programCreateTool.handler(
      { name: "reflect", prompt: "y", daydream: true },
      ctxFor(db, owner),
    );
    const id = created.content.program_id;
    const res = await programUpdateTool.handler({ id, cadence_seconds: 7200 }, ctxFor(db, owner));
    expect(res.success).toBe(true);
    const row = await getProgram(db, id);
    expect(row!.schedule_kind).toBe("interval");
    expect(row!.next_run_at).not.toBeNull();
  });

  it("program_update changes skip_when_no_notes on its own", async () => {
    const created = await programCreateTool.handler(
      { name: "reflect", prompt: "y", daydream: true },
      ctxFor(db, owner),
    );
    const id = created.content.program_id;
    const res = await programUpdateTool.handler(
      { id, skip_when_no_notes: true },
      ctxFor(db, owner),
    );
    expect(res.success).toBe(true);
    expect(res.content.updated_fields).toEqual(["skip_when_no_notes"]);
    expect(parseProgramRow((await getProgram(db, id))!).skipWhenNoNotes).toBe(true);
  });

  it("a daydream schedule has no computed next run, after a run or on resume", async () => {
    expect(computeNextRunAt({ kind: "daydream" }, T)).toBeNull();

    const { id } = await createProgram(db, {
      ownerPrincipalId: owner,
      name: "reflect",
      prompt: "y",
      modelAlias: "fast",
      schedule: { kind: "daydream" },
    });
    expect(recomputeNextRun((await getProgram(db, id))!)).toBeNull();
  });

  it("the executor keeps a daydream program unscheduled and ignores a next-interval override", async () => {
    const { id } = await createProgram(db, {
      ownerPrincipalId: owner,
      name: "reflect",
      prompt: "y",
      modelAlias: "fast",
      schedule: { kind: "daydream" },
    });
    const program = parseProgramRow((await getProgram(db, id))!);
    await runProgramOnce(db, program, {
      runIteration: async () => ({ status: "ok", directive: { nextIntervalSeconds: 60 } }),
      now: () => T,
    });

    const row = await getProgram(db, id);
    expect(row!.status).toBe("active");
    expect(row!.next_run_at).toBeNull();
    expect(row!.run_count).toBe(1);
  });

  it("recordRun stores the daydream flag, defaulting to false", async () => {
    const { id } = await createProgram(db, {
      ownerPrincipalId: owner,
      name: "reflect",
      prompt: "y",
      modelAlias: "fast",
      schedule: { kind: "daydream" },
    });
    await recordRun(db, { programId: id, status: "ok", startedAt: T, daydream: true });
    await recordRun(db, { programId: id, status: "ok", startedAt: T });

    const runs = await listProgramRuns(db, id);
    const flags = runs.map((r) => Boolean(r.daydream)).sort();
    expect(flags).toEqual([false, true]);
  });
});
