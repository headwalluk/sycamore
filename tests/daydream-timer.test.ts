import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertConversation, insertPrincipal, insertTurn } from "./helpers/db.js";
import { createProgram, getProgram, listProgramRuns, recordRun } from "../src/programs/queries.js";
import { insertSelfNote } from "../src/monologue/notes.js";
import {
  checkDaydreamGates,
  countDaydreamsToday,
  DAYDREAM_HOLD_REASONS,
  lastDaydreamAttemptAt,
  listDaydreamCandidates,
  runDaydream,
  type DaydreamContext,
  type DaydreamSettings,
} from "../src/daydream/timer.js";
import { parseDaydreamWindow, type DaydreamPeriod } from "../src/daydream/window.js";
import type { IterationOutcome } from "../src/programs/executor.js";
import type { CreateProgramInput, Program } from "../src/programs/types.js";

function period(windowText: string, idleMinutes: number, minGapMinutes: number): DaydreamPeriod {
  return { window: parseDaydreamWindow(windowText), windowText, idleMinutes, minGapMinutes };
}

// 14:00 UTC on a Monday: inside the default 09:00-21:00 window in UTC.
const NOW = "2026-09-28T14:00:00.000Z";
const TIMEZONE = "UTC";

describe("the daydream timer (M50.1)", () => {
  let db: Knex;
  let owner: string;
  let conversationId: string;
  let isBusy: boolean;
  let isLockHeld: boolean;
  let ranPrograms: string[];
  let outcome: IterationOutcome;

  const settings: DaydreamSettings = {
    enabled: true,
    maxPerDay: 3,
    periods: [period("09:00-21:00", 20, 60)],
  };

  function context(overrides: Partial<DaydreamSettings> = {}): DaydreamContext {
    return {
      db,
      settings: { ...settings, ...overrides },
      timezone: TIMEZONE,
      isBusy: () => isBusy,
      isMemoryLockHeld: () => isLockHeld,
      executorDeps: {
        runIteration: async (program: Program) => {
          ranPrograms.push(program.id);
          return outcome;
        },
        now: () => NOW,
      },
    };
  }

  function daydreamProgram(overrides: Partial<CreateProgramInput> = {}): CreateProgramInput {
    return {
      ownerPrincipalId: owner,
      name: "reflect",
      prompt: "reflect",
      modelAlias: "fast",
      schedule: { kind: "daydream" },
      skipWhenNoNotes: false,
      ...overrides,
    };
  }

  async function addHumanTurn(completedAt: string): Promise<void> {
    await insertTurn(db, conversationId, 1, { created_at: completedAt, completed_at: completedAt });
  }

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
    conversationId = await insertConversation(db, owner);
    isBusy = false;
    isLockHeld = false;
    ranPrograms = [];
    outcome = { status: "ok" };
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe("gates", () => {
    it("are open for an idle agent inside the window with no recent daydream", async () => {
      await addHumanTurn("2026-09-28T13:00:00.000Z");
      expect(await checkDaydreamGates(context(), NOW)).toEqual({
        open: true,
        period: "09:00-21:00",
      });
    });

    it("hold when the timer is switched off", async () => {
      expect(await checkDaydreamGates(context({ enabled: false }), NOW)).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.DISABLED,
      });
    });

    it("hold while anything is in flight", async () => {
      isBusy = true;
      expect(await checkDaydreamGates(context(), NOW)).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.BUSY,
      });
    });

    it("hold outside the window", async () => {
      expect(await checkDaydreamGates(context(), "2026-09-28T03:00:00.000Z")).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.OUTSIDE_WINDOW,
      });
    });

    it("hold while a dream or housekeeping holds the memory lock", async () => {
      isLockHeld = true;
      expect(await checkDaydreamGates(context(), NOW)).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.MEMORY_LOCK_HELD,
        period: "09:00-21:00",
      });
    });

    it("hold until min_gap_minutes after the last attempt, skipped attempts included", async () => {
      const { id } = await createProgram(db, daydreamProgram());
      await recordRun(db, {
        programId: id,
        status: "skipped",
        startedAt: "2026-09-28T13:30:00.000Z",
        daydream: true,
      });
      expect(await checkDaydreamGates(context(), NOW)).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.TOO_SOON,
        period: "09:00-21:00",
      });
      expect(await checkDaydreamGates(context(), "2026-09-28T14:31:00.000Z")).toEqual({
        open: true,
        period: "09:00-21:00",
      });
    });

    it("hold once max_per_day daydreams have run today", async () => {
      const { id } = await createProgram(db, daydreamProgram());
      for (const hour of ["09", "10", "11"]) {
        await recordRun(db, {
          programId: id,
          status: "ok",
          startedAt: `2026-09-28T${hour}:00:00.000Z`,
          daydream: true,
        });
      }
      expect(await checkDaydreamGates(context(), NOW)).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.DAILY_CAP_REACHED,
        period: "09:00-21:00",
      });
    });

    it("hold until the agent has been idle for idle_minutes", async () => {
      await addHumanTurn("2026-09-28T13:50:00.000Z");
      expect(await checkDaydreamGates(context(), NOW)).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.NOT_IDLE,
        period: "09:00-21:00",
      });
    });
  });

  describe("periods (M50.2)", () => {
    // Paul's example from the daydream design (M50.2), in UTC.
    const periods = [
      period("06:00-08:30", 10, 30),
      period("08:30-17:30", 20, 60),
      period("17:30-21:30", 10, 20),
    ];

    async function recordAttemptAt(startedAt: string): Promise<void> {
      const { id } = await createProgram(db, daydreamProgram({ name: `run-${startedAt}` }));
      await recordRun(db, { programId: id, status: "ok", startedAt, daydream: true });
    }

    it("hold outside every period", async () => {
      const gate = await checkDaydreamGates(context({ periods }), "2026-09-28T22:00:00.000Z");
      expect(gate).toEqual({ open: false, reason: DAYDREAM_HOLD_REASONS.OUTSIDE_WINDOW });
    });

    // 15 idle minutes: enough for the early period (10), not for daytime (20).
    it("use the idle time of the period the clock is in: open in the early period", async () => {
      await addHumanTurn("2026-09-28T07:45:00.000Z");
      expect(await checkDaydreamGates(context({ periods }), "2026-09-28T08:00:00.000Z")).toEqual({
        open: true,
        period: "06:00-08:30",
      });
    });

    it("use the idle time of the period the clock is in: held in the daytime period", async () => {
      await addHumanTurn("2026-09-28T09:45:00.000Z");
      expect(await checkDaydreamGates(context({ periods }), "2026-09-28T10:00:00.000Z")).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.NOT_IDLE,
        period: "08:30-17:30",
      });
    });

    it("use the gap of the period the clock is in", async () => {
      await recordAttemptAt("2026-09-28T17:40:00.000Z");
      // 25 minutes on: past the evening gap (20).
      expect(await checkDaydreamGates(context({ periods }), "2026-09-28T18:05:00.000Z")).toEqual({
        open: true,
        period: "17:30-21:30",
      });
    });

    it("measure the gap from the last attempt, even one in an earlier period", async () => {
      await recordAttemptAt("2026-09-28T08:20:00.000Z");
      // 08:40 is in the daytime period: its 60-minute gap runs from 08:20.
      expect(await checkDaydreamGates(context({ periods }), "2026-09-28T08:40:00.000Z")).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.TOO_SOON,
        period: "08:30-17:30",
      });
      expect(await checkDaydreamGates(context({ periods }), "2026-09-28T09:20:00.000Z")).toEqual({
        open: true,
        period: "08:30-17:30",
      });
    });

    it("share one daily cap across every period", async () => {
      await recordAttemptAt("2026-09-28T06:30:00.000Z");
      await recordAttemptAt("2026-09-28T07:30:00.000Z");
      await recordAttemptAt("2026-09-28T10:00:00.000Z");
      expect(await checkDaydreamGates(context({ periods }), "2026-09-28T19:00:00.000Z")).toEqual({
        open: false,
        reason: DAYDREAM_HOLD_REASONS.DAILY_CAP_REACHED,
        period: "17:30-21:30",
      });
    });
  });

  describe("state derived from program_runs", () => {
    it("the last attempt includes skipped daydream runs but not ordinary runs", async () => {
      const { id } = await createProgram(db, daydreamProgram());
      expect(await lastDaydreamAttemptAt(db)).toBeNull();
      await recordRun(db, { programId: id, status: "ok", startedAt: "2026-09-28T13:55:00.000Z" });
      await recordRun(db, {
        programId: id,
        status: "skipped",
        startedAt: "2026-09-28T12:00:00.000Z",
        daydream: true,
      });
      expect(await lastDaydreamAttemptAt(db)).toBe("2026-09-28T12:00:00.000Z");
    });

    it("today's count excludes skips and runs from other agent-local days, and counts failures", async () => {
      const { id } = await createProgram(db, daydreamProgram());
      const runs = [
        { status: "ok" as const, startedAt: "2026-09-28T09:00:00.000Z" },
        { status: "failed" as const, startedAt: "2026-09-28T10:00:00.000Z" },
        { status: "skipped" as const, startedAt: "2026-09-28T11:00:00.000Z" },
        { status: "ok" as const, startedAt: "2026-09-27T20:00:00.000Z" },
      ];
      for (const run of runs) {
        await recordRun(db, { programId: id, ...run, daydream: true });
      }
      expect(await countDaydreamsToday(db, NOW, TIMEZONE)).toBe(2);
    });

    it("today is the agent-local day, not the UTC day", async () => {
      const { id } = await createProgram(db, daydreamProgram());
      // 23:30 UTC on the 28th is 00:30 on the 29th in London (BST).
      await recordRun(db, {
        programId: id,
        status: "ok",
        startedAt: "2026-09-28T23:30:00.000Z",
        daydream: true,
      });
      expect(await countDaydreamsToday(db, "2026-09-29T08:00:00.000Z", "Europe/London")).toBe(1);
      expect(await countDaydreamsToday(db, "2026-09-29T08:00:00.000Z", "UTC")).toBe(0);
    });
  });

  describe("candidates and running", () => {
    it("candidates are active, idle daydream programs, least recently run first", async () => {
      const never = await createProgram(db, daydreamProgram({ name: "never" }));
      const older = await createProgram(db, daydreamProgram({ name: "older" }));
      const newer = await createProgram(db, daydreamProgram({ name: "newer" }));
      await createProgram(db, daydreamProgram({ name: "paused", status: "paused" }));
      await createProgram(
        db,
        daydreamProgram({
          name: "hourly",
          schedule: { kind: "interval", intervalSeconds: 3600 },
          nextRunAt: NOW,
        }),
      );
      await db("programs").where("id", older.id).update({ last_run_at: "2026-09-28T09:00:00Z" });
      await db("programs").where("id", newer.id).update({ last_run_at: "2026-09-28T12:00:00Z" });

      const running = await createProgram(db, daydreamProgram({ name: "running" }));
      await db("programs").where("id", running.id).update({ running_since: NOW });

      const candidates = await listDaydreamCandidates(db);
      expect(candidates.map((p) => p.id)).toEqual([never.id, older.id, newer.id]);
    });

    it("runs exactly one program per daydream, tagged as a daydream", async () => {
      const first = await createProgram(db, daydreamProgram({ name: "first" }));
      await createProgram(db, daydreamProgram({ name: "second" }));

      const result = await runDaydream(context());
      expect(result).toEqual({ ranProgramId: first.id, skippedProgramIds: [] });
      expect(ranPrograms).toEqual([first.id]);

      const runs = await listProgramRuns(db, first.id);
      expect(runs).toHaveLength(1);
      expect(Boolean(runs[0].daydream)).toBe(true);
      expect((await getProgram(db, first.id))!.next_run_at).toBeNull();
    });

    it("a program with nothing to do is skipped for free and the next one runs", async () => {
      const reflect = await createProgram(
        db,
        daydreamProgram({
          name: "reflect",
          conversationMode: "monologue",
          deliveryMode: "silent",
          skipWhenNoNotes: null,
        }),
      );
      const feed = await createProgram(db, daydreamProgram({ name: "feed" }));

      const result = await runDaydream(context());
      expect(result).toEqual({ ranProgramId: feed.id, skippedProgramIds: [reflect.id] });
      expect(ranPrograms).toEqual([feed.id]);
      expect(await countDaydreamsToday(db, NOW, TIMEZONE)).toBe(1);
    });

    it("when every candidate skips, nothing counts towards the daily cap but the gap starts", async () => {
      await createProgram(
        db,
        daydreamProgram({
          conversationMode: "monologue",
          deliveryMode: "silent",
          skipWhenNoNotes: null,
        }),
      );

      const result = await runDaydream(context());
      expect(result.ranProgramId).toBeNull();
      expect(result.skippedProgramIds).toHaveLength(1);
      expect(ranPrograms).toEqual([]);
      expect(await countDaydreamsToday(db, NOW, TIMEZONE)).toBe(0);
      expect(await lastDaydreamAttemptAt(db)).toBe(NOW);
    });

    it("a waiting note lets a notes-only monologue program run", async () => {
      const reflect = await createProgram(
        db,
        daydreamProgram({
          conversationMode: "monologue",
          deliveryMode: "silent",
          skipWhenNoNotes: null,
        }),
      );
      await insertSelfNote(db, {
        text: "worth remembering",
        sourceConversationId: conversationId,
        sourceContactId: null,
      });

      const result = await runDaydream(context());
      expect(result.ranProgramId).toBe(reflect.id);
    });

    it("with no daydream programs at all, a daydream does nothing and records nothing", async () => {
      const result = await runDaydream(context());
      expect(result).toEqual({ ranProgramId: null, skippedProgramIds: [] });
      expect(await lastDaydreamAttemptAt(db)).toBeNull();
    });

    it("a failed daydream run still counts towards the daily cap", async () => {
      outcome = { status: "failed", error: "provider down" };
      await createProgram(db, daydreamProgram());
      await runDaydream(context());
      expect(await countDaydreamsToday(db, NOW, TIMEZONE)).toBe(1);
    });
  });
});
