import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { Scheduler, type SchedulerDaydreamDeps } from "../src/scheduler/index.js";
import { DEFAULT_SCHEDULER_CONFIG, type TriggerRunnerDeps } from "../src/scheduler/types.js";
import type { ProgramRunnerDeps } from "../src/programs/run-iteration.js";
import { createProgram, listProgramRuns } from "../src/programs/queries.js";
import { parseDaydreamWindow } from "../src/daydream/window.js";
import { createTestDb, insertPrincipal } from "./helpers/db.js";

const POLL_MS = 20;
const WAIT_BUDGET_MS = 3000;
const STALE_MS = 30 * 60 * 1000;

/** Poll until `check` is true or the budget runs out. */
async function waitFor(check: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + WAIT_BUDGET_MS;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return check();
}

describe("the scheduler's daydream tick (M50.1)", () => {
  let db: Knex;
  let owner: string;
  let tmpRoot: string;
  let scheduler: Scheduler | null;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-daydream-"));
    scheduler = null;
  });

  afterEach(async () => {
    await scheduler?.stop();
    await db.destroy();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function daydreamDeps(): SchedulerDaydreamDeps {
    return {
      settings: {
        enabled: true,
        maxPerDay: 8,
        periods: [
          {
            window: parseDaydreamWindow("00:00-24:00"),
            windowText: "00:00-24:00",
            idleMinutes: 20,
            minGapMinutes: 60,
          },
        ],
      },
      timezone: "UTC",
      memoryLockPath: join(tmpRoot, "dream.lock"),
      memoryLockStaleMs: STALE_MS,
    };
  }

  /**
   * A scheduler whose triggers and program runner are never exercised: the
   * only program is a notes-only monologue daydream with no notes waiting, so
   * the daydream skips it without dispatching anything to a model.
   */
  function startScheduler(): Scheduler {
    const built = new Scheduler(
      {
        db,
        triggerRunnerDeps: { db } as unknown as TriggerRunnerDeps,
        programRunnerDeps: { db, monologue: { enabled: true } } as unknown as ProgramRunnerDeps,
        daydream: daydreamDeps(),
      },
      { ...DEFAULT_SCHEDULER_CONFIG, fallbackTickSeconds: 300 },
    );
    built.start();
    return built;
  }

  async function createNotesOnlyDaydream(): Promise<string> {
    const { id } = await createProgram(db, {
      ownerPrincipalId: owner,
      name: "reflect",
      prompt: "reflect on your notes",
      modelAlias: "fast",
      schedule: { kind: "daydream" },
      conversationMode: "monologue",
      deliveryMode: "silent",
    });
    return id;
  }

  it("an idle tick starts a daydream, which skips a program with nothing to do", async () => {
    const id = await createNotesOnlyDaydream();
    scheduler = startScheduler();
    scheduler.signal();

    const hasDaydreamed = await waitFor(async () => (await listProgramRuns(db, id)).length > 0);
    expect(hasDaydreamed).toBe(true);
    const runs = await listProgramRuns(db, id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("skipped");
    expect(Boolean(runs[0].daydream)).toBe(true);

    // The skip started the gap, so another signal doesn't daydream again.
    scheduler.signal();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await listProgramRuns(db, id)).toHaveLength(1);
  });

  it("no daydream starts while the memory lock is held", async () => {
    const id = await createNotesOnlyDaydream();
    writeFileSync(join(tmpRoot, "dream.lock"), "");
    scheduler = startScheduler();
    scheduler.signal();

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await listProgramRuns(db, id)).toHaveLength(0);
  });
});
