import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal } from "./helpers/db.js";
import {
  programCreateTool,
  programListTool,
  programShowTool,
  programUpdateTool,
  programPauseTool,
  programResumeTool,
  programCancelTool,
} from "../src/programs/management-tools.js";
import { getProgram } from "../src/programs/queries.js";
import { PROGRAM_MAX_TOOL_ROUNDS_CEILING } from "../src/programs/types.js";
import type { ToolContext } from "../src/tools/types.js";

function ctxFor(db: Knex, principalId: string): ToolContext {
  return { env: "test", flow: "conversation", db, principalId };
}

describe("program management tools (M46.1)", () => {
  let db: Knex;
  let owner: string;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe("program_create", () => {
    it("creates a wall-clock SCHEDULE (cron) program", async () => {
      const res = await programCreateTool.handler(
        { name: "morning", prompt: "do the thing", schedule: "0 7 * * *", timezone: "UTC" },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(true);
      expect(res.content.shape).toBe("recurring");
      expect(res.content.timing_summary).toBe("0 7 * * *");
      const row = await getProgram(db, res.content.program_id);
      expect(row!.schedule_kind).toBe("cron");
      expect(row!.cron_expression).toBe("0 7 * * *");
      expect(row!.status).toBe("active");
      expect(row!.next_run_at).not.toBeNull();
    });

    it("creates a finish-to-start CADENCE (interval) program that fires promptly", async () => {
      const res = await programCreateTool.handler(
        { name: "hourly", prompt: "do the thing", cadence_seconds: 3600 },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(true);
      expect(res.content.timing_summary).toBe("3600s cadence");
      const row = await getProgram(db, res.content.program_id);
      expect(row!.schedule_kind).toBe("interval");
      expect(row!.interval_seconds).toBe(3600);
      expect(row!.next_run_at).not.toBeNull();
    });

    it("creates a one-shot (once) program, defaulting its shape to once", async () => {
      const res = await programCreateTool.handler(
        { name: "remind", prompt: "ping me", run_at: "2099-01-01T09:00:00Z" },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(true);
      expect(res.content.shape).toBe("once");
      const row = await getProgram(db, res.content.program_id);
      expect(row!.schedule_kind).toBe("once");
      expect(row!.run_at).toBe("2099-01-01T09:00:00.000Z");
      expect(row!.next_run_at).toBe("2099-01-01T09:00:00.000Z");
    });

    it("rejects zero timing inputs", async () => {
      const res = await programCreateTool.handler({ name: "x", prompt: "y" }, ctxFor(db, owner));
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("INVALID_TIMING");
    });

    it("rejects more than one timing input", async () => {
      const res = await programCreateTool.handler(
        { name: "x", prompt: "y", schedule: "0 7 * * *", cadence_seconds: 3600 },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("INVALID_TIMING");
    });

    it("enforces the once-per-minute schedule floor", async () => {
      const res = await programCreateTool.handler(
        { name: "x", prompt: "y", schedule: "* * * * * *", timezone: "UTC" },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("SCHEDULE_TOO_FAST");
    });

    it("enforces the finish-to-start cadence floor", async () => {
      const res = await programCreateTool.handler(
        { name: "x", prompt: "y", cadence_seconds: 30 },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("CADENCE_TOO_FAST");
    });

    it("stores an explicit max_tool_rounds", async () => {
      const res = await programCreateTool.handler(
        { name: "audit", prompt: "analyse the repo", cadence_seconds: 3600, max_tool_rounds: 100 },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(true);
      expect((await getProgram(db, res.content.program_id))!.max_tool_rounds).toBe(100);
    });

    it("clamps a max_tool_rounds above the ceiling", async () => {
      const res = await programCreateTool.handler(
        { name: "x", prompt: "y", cadence_seconds: 3600, max_tool_rounds: 100_000 },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(true);
      expect((await getProgram(db, res.content.program_id))!.max_tool_rounds).toBe(
        PROGRAM_MAX_TOOL_ROUNDS_CEILING,
      );
    });

    it("rejects a non-positive max_tool_rounds", async () => {
      const res = await programCreateTool.handler(
        { name: "x", prompt: "y", cadence_seconds: 3600, max_tool_rounds: 0 },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("INVALID_MAX_TOOL_ROUNDS");
    });
  });

  it("refuses to show a program owned by a different principal", async () => {
    const other = await insertPrincipal(db, { display_name: "Other" });
    const created = await programCreateTool.handler(
      { name: "mine", prompt: "do the thing", cadence_seconds: 3600 },
      ctxFor(db, owner),
    );
    const res = await programShowTool.handler(
      { id: created.content.program_id },
      ctxFor(db, other),
    );
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe("PERMISSION_DENIED");
  });

  it("lists owned programs and hides terminal ones unless asked", async () => {
    await programCreateTool.handler(
      { name: "alive", prompt: "do", cadence_seconds: 3600 },
      ctxFor(db, owner),
    );
    const doomed = await programCreateTool.handler(
      { name: "doomed", prompt: "do", cadence_seconds: 3600 },
      ctxFor(db, owner),
    );
    await programCancelTool.handler({ id: doomed.content.program_id }, ctxFor(db, owner));

    const def = await programListTool.handler({}, ctxFor(db, owner));
    const names = def.content.programs.map((p) => p.name);
    expect(names).toContain("alive");
    expect(names).not.toContain("doomed");

    const all = await programListTool.handler({ include_terminal: true }, ctxFor(db, owner));
    expect(all.content.programs.map((p) => p.name)).toContain("doomed");
  });

  it("shows full detail of an owned program", async () => {
    const created = await programCreateTool.handler(
      {
        name: "detail",
        prompt: "the prompt",
        schedule: "0 9 * * *",
        timezone: "UTC",
        model_alias: "code",
      },
      ctxFor(db, owner),
    );
    const res = await programShowTool.handler(
      { id: created.content.program_id },
      ctxFor(db, owner),
    );
    expect(res.success).toBe(true);
    expect(res.content.prompt).toBe("the prompt");
    expect(res.content.timing).toBe("0 9 * * *");
    expect(res.content.model_alias).toBe("code");
    expect(res.content.allowed_tools).toBeNull();
  });

  it("pauses, resumes (recomputing next run), and cancels a program", async () => {
    const created = await programCreateTool.handler(
      { name: "lifecycle", prompt: "do", schedule: "0 7 * * *", timezone: "UTC" },
      ctxFor(db, owner),
    );
    const id = created.content.program_id;

    const paused = await programPauseTool.handler({ id }, ctxFor(db, owner));
    expect(paused.content.status).toBe("paused");
    expect(paused.content.status_change).toBe("applied");
    let row = await getProgram(db, id);
    expect(row!.status).toBe("paused");
    expect(row!.next_run_at).toBeNull();

    // Pausing again is a no-op.
    const pausedAgain = await programPauseTool.handler({ id }, ctxFor(db, owner));
    expect(pausedAgain.content.status_change).toBe("no_op");

    const resumed = await programResumeTool.handler({ id }, ctxFor(db, owner));
    expect(resumed.content.status).toBe("active");
    expect(resumed.content.next_run_at).not.toBeNull();
    row = await getProgram(db, id);
    expect(row!.status).toBe("active");
    expect(row!.next_run_at).not.toBeNull();

    const cancelled = await programCancelTool.handler({ id }, ctxFor(db, owner));
    expect(cancelled.content.status).toBe("cancelled");
    expect(cancelled.content.status_change).toBe("applied");
    row = await getProgram(db, id);
    expect(row!.status).toBe("cancelled");
    expect(row!.completed_at).not.toBeNull();

    // A terminal program can't be paused.
    const pauseTerminal = await programPauseTool.handler({ id }, ctxFor(db, owner));
    expect(pauseTerminal.success).toBe(false);
    expect(pauseTerminal.error?.code).toBe("PROGRAM_TERMINAL");
  });

  describe("program_update", () => {
    async function makeProgram(over: Record<string, unknown> = {}): Promise<string> {
      const res = await programCreateTool.handler(
        { name: "p", prompt: "do", cadence_seconds: 3600, ...over },
        ctxFor(db, owner),
      );
      return res.content.program_id;
    }

    it("changes the model and prompt in place", async () => {
      const id = await makeProgram();
      const res = await programUpdateTool.handler(
        { id, model_alias: "code", prompt: "do it better" },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(true);
      expect(res.content.updated_fields.sort()).toEqual(["model_alias", "prompt"]);
      const row = await getProgram(db, id);
      expect(row!.model_alias).toBe("code");
      expect(row!.prompt).toBe("do it better");
    });

    it("sets max_tool_rounds, and 0 clears it back to the default", async () => {
      const id = await makeProgram();
      const set = await programUpdateTool.handler({ id, max_tool_rounds: 120 }, ctxFor(db, owner));
      expect(set.success).toBe(true);
      expect(set.content.updated_fields).toContain("max_tool_rounds");
      expect((await getProgram(db, id))!.max_tool_rounds).toBe(120);

      const cleared = await programUpdateTool.handler(
        { id, max_tool_rounds: 0 },
        ctxFor(db, owner),
      );
      expect(cleared.success).toBe(true);
      expect((await getProgram(db, id))!.max_tool_rounds).toBeNull();
    });

    it("retimes a program (cadence → wall-clock schedule), recomputing the next run", async () => {
      const id = await makeProgram(); // interval program
      const res = await programUpdateTool.handler(
        { id, schedule: "0 7 * * *", timezone: "UTC" },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(true);
      expect(res.content.updated_fields).toContain("timing");
      expect(res.content.timing).toBe("0 7 * * *");
      const row = await getProgram(db, id);
      expect(row!.schedule_kind).toBe("cron");
      expect(row!.cron_expression).toBe("0 7 * * *");
      expect(row!.interval_seconds).toBeNull();
      expect(row!.next_run_at).not.toBeNull();
    });

    it("does not schedule a paused program when retiming it", async () => {
      const id = await makeProgram();
      await programPauseTool.handler({ id }, ctxFor(db, owner));
      await programUpdateTool.handler({ id, cadence_seconds: 7200 }, ctxFor(db, owner));
      const row = await getProgram(db, id);
      expect(row!.interval_seconds).toBe(7200);
      expect(row!.status).toBe("paused");
      expect(row!.next_run_at).toBeNull(); // still unscheduled until resume
    });

    it("rejects more than one timing input", async () => {
      const id = await makeProgram();
      const res = await programUpdateTool.handler(
        { id, schedule: "0 7 * * *", run_at: "2099-01-01T09:00:00Z" },
        ctxFor(db, owner),
      );
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("INVALID_TIMING");
    });

    it("rejects an update with no fields to change", async () => {
      const id = await makeProgram();
      const res = await programUpdateTool.handler({ id }, ctxFor(db, owner));
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("NO_UPDATE_FIELDS");
    });

    it("refuses to update a terminal program", async () => {
      const id = await makeProgram();
      await programCancelTool.handler({ id }, ctxFor(db, owner));
      const res = await programUpdateTool.handler({ id, model_alias: "code" }, ctxFor(db, owner));
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("PROGRAM_TERMINAL");
    });

    it("refuses to update a program owned by a different principal", async () => {
      const other = await insertPrincipal(db, { display_name: "Other" });
      const id = await makeProgram();
      const res = await programUpdateTool.handler({ id, model_alias: "code" }, ctxFor(db, other));
      expect(res.success).toBe(false);
      expect(res.error?.code).toBe("PERMISSION_DENIED");
    });
  });

  describe("conversation_mode (M50)", () => {
    it("creates an ephemeral program by default", async () => {
      const res = await programCreateTool.handler(
        { name: "digest", prompt: "p", cadence_seconds: 3600 },
        ctxFor(db, owner),
      );
      const row = await getProgram(db, res.content.program_id);
      expect(row!.conversation_mode).toBe("ephemeral");
      expect(row!.delivery_mode).toBe("auto");
    });

    it("makes a monologue program silent, and refuses an explicit auto delivery", async () => {
      const ok = await programCreateTool.handler(
        { name: "reflect", prompt: "p", cadence_seconds: 3600, conversation_mode: "monologue" },
        ctxFor(db, owner),
      );
      expect(ok.success).toBe(true);
      const row = await getProgram(db, ok.content.program_id);
      expect(row!.conversation_mode).toBe("monologue");
      expect(row!.delivery_mode).toBe("silent");

      const refused = await programCreateTool.handler(
        {
          name: "loud",
          prompt: "p",
          cadence_seconds: 3600,
          conversation_mode: "monologue",
          delivery_mode: "auto",
        },
        ctxFor(db, owner),
      );
      expect(refused.error?.code).toBe("MONOLOGUE_MUST_BE_SILENT");
    });

    it("rejects an unknown conversation_mode", async () => {
      const res = await programCreateTool.handler(
        {
          name: "x",
          prompt: "p",
          cadence_seconds: 3600,
          conversation_mode: "chatty" as unknown as "monologue",
        },
        ctxFor(db, owner),
      );
      expect(res.error?.code).toBe("INVALID_CONVERSATION_MODE");
    });

    it("switching a program to monologue silences it, and it can't be made loud again", async () => {
      const created = await programCreateTool.handler(
        { name: "digest", prompt: "p", cadence_seconds: 3600 },
        ctxFor(db, owner),
      );
      const id = created.content.program_id;

      const switched = await programUpdateTool.handler(
        { id, conversation_mode: "monologue" },
        ctxFor(db, owner),
      );
      expect(switched.success).toBe(true);
      expect(switched.content.updated_fields).toEqual(["conversation_mode", "delivery_mode"]);
      const row = await getProgram(db, id);
      expect(row!.conversation_mode).toBe("monologue");
      expect(row!.delivery_mode).toBe("silent");

      const loud = await programUpdateTool.handler(
        { id, delivery_mode: "auto" },
        ctxFor(db, owner),
      );
      expect(loud.error?.code).toBe("MONOLOGUE_MUST_BE_SILENT");
    });

    it("shows the conversation mode", async () => {
      const created = await programCreateTool.handler(
        { name: "reflect", prompt: "p", cadence_seconds: 3600, conversation_mode: "monologue" },
        ctxFor(db, owner),
      );
      const shown = await programShowTool.handler(
        { id: created.content.program_id },
        ctxFor(db, owner),
      );
      expect(shown.content.conversation_mode).toBe("monologue");
    });
  });

  describe("times in results (M58)", () => {
    // Sam asked Robin about a queue-drain program at 09:59 BST; it had
    // last run at 09:58 BST (08:58 UTC). Pin the clock and zone so the
    // local and relative strings are exact.
    const NOW = "2026-10-15T08:59:00.000Z";
    let originalTz: string | undefined;

    beforeEach(() => {
      originalTz = process.env.TZ;
      process.env.TZ = "Europe/London";
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(NOW));
    });

    afterEach(() => {
      vi.useRealTimers();
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    async function createDrain(): Promise<string> {
      const created = await programCreateTool.handler(
        { name: "queue-drain", prompt: "drain the queue", cadence_seconds: 300 },
        ctxFor(db, owner),
      );
      return created.content.program_id;
    }

    async function setTimes(id: string, times: Record<string, string | null>): Promise<void> {
      await db("programs").where("id", id).update(times);
    }

    it("program_show gives last and next run in local and relative time", async () => {
      const id = await createDrain();
      await setTimes(id, {
        last_run_at: "2026-10-15T08:58:00.000Z",
        next_run_at: "2026-10-15T09:03:00.000Z",
      });

      const shown = await programShowTool.handler({ id }, ctxFor(db, owner));
      expect(shown.content.last_run_at).toBe("2026-10-15T08:58:00.000Z");
      expect(shown.content.last_run_local).toBe("Thu 2026-10-15 09:58 BST");
      expect(shown.content.last_run_relative).toBe("1 minute ago");
      expect(shown.content.next_run_local).toBe("Thu 2026-10-15 10:03 BST");
      expect(shown.content.next_run_relative).toBe("in 4 minutes");
      expect(shown.content.created_local).toBe("Thu 2026-10-15 09:59 BST");
      expect(shown.content.created_relative).toBe("just now");
      expect(shown.content.running_since).toBeNull();
      expect(shown.content.completed_local).toBeNull();
      expect(shown.content.as_of).toBe("Thu 2026-10-15 09:59 BST");
    });

    it("program_show says a run in progress is running now", async () => {
      const id = await createDrain();
      await setTimes(id, {
        next_run_at: "2026-10-15T08:55:00.000Z",
        running_since: "2026-10-15T08:55:10.000Z",
      });

      const shown = await programShowTool.handler({ id }, ctxFor(db, owner));
      expect(shown.content.next_run_relative).toBe("running now");
      expect(shown.content.running_since_local).toBe("Thu 2026-10-15 09:55 BST");
      expect(shown.content.running_since_relative).toBe("4 minutes ago");
    });

    it("program_list flags a program that's overdue and gives its last run", async () => {
      const id = await createDrain();
      await setTimes(id, {
        last_run_at: "2026-10-15T07:54:00.000Z",
        next_run_at: "2026-10-15T08:53:00.000Z",
      });

      const listed = await programListTool.handler({}, ctxFor(db, owner));
      const drain = listed.content.programs.find((p) => p.id === id);
      expect(drain?.last_run_relative).toBe("65 minutes ago");
      expect(drain?.next_run_relative).toBe("overdue by 6 minutes");
      expect(listed.content.as_of).toBe("Thu 2026-10-15 09:59 BST");
    });

    it("program_create gives the first run in local time", async () => {
      const created = await programCreateTool.handler(
        { name: "remind", prompt: "ping me", run_at: "2026-10-15T12:00:00Z" },
        ctxFor(db, owner),
      );
      expect(created.content.next_run_local).toBe("Thu 2026-10-15 13:00 BST");
      expect(created.content.next_run_relative).toBe("in 3 hours");
    });

    it("program_create says a new cadence program's first run is due now", async () => {
      const created = await programCreateTool.handler(
        { name: "drain", prompt: "p", cadence_seconds: 300 },
        ctxFor(db, owner),
      );
      expect(created.content.next_run_relative).toBe("due now");
    });

    it("program_update returns the next run after a timing change", async () => {
      const id = await createDrain();
      const updated = await programUpdateTool.handler(
        { id, run_at: "2026-10-16T08:59:00Z" },
        ctxFor(db, owner),
      );
      expect(updated.success).toBe(true);
      expect(updated.content.next_run_local).toBe("Fri 2026-10-16 09:59 BST");
      expect(updated.content.next_run_relative).toBe("in 24 hours");
    });

    it("pause clears the next run and resume gives the new one", async () => {
      const id = await createDrain();
      const paused = await programPauseTool.handler({ id }, ctxFor(db, owner));
      expect(paused.content.next_run_at).toBeNull();
      expect(paused.content.next_run_local).toBeNull();
      expect(paused.content.next_run_relative).toBeNull();

      const resumed = await programResumeTool.handler({ id }, ctxFor(db, owner));
      expect(resumed.content.next_run_local).toMatch(/^Thu 2026-10-15 \d{2}:\d{2} BST$/);
      expect(resumed.content.next_run_relative).not.toBeNull();
      expect(resumed.content.as_of).toBe("Thu 2026-10-15 09:59 BST");
    });
  });
});
