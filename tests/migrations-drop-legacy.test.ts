import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertTriggerQueueEntry } from "./helpers/db.js";
import { up as dropLegacy } from "../src/db/migrations/20261005120000_drop_legacy_tasks_and_crons.js";

describe("drop_legacy_tasks_and_crons migration", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("marks waiting cron and task-report triggers as skipped, and leaves every other trigger alone", async () => {
    const pendingCron = await insertTriggerQueueEntry(db, { kind: "cron", status: "pending" });
    const processingReport = await insertTriggerQueueEntry(db, {
      kind: "task_report",
      status: "processing",
    });
    const doneCron = await insertTriggerQueueEntry(db, { kind: "cron", status: "done" });
    const pendingEvent = await insertTriggerQueueEntry(db, { kind: "event", status: "pending" });

    await dropLegacy(db);

    const statusOf = async (id: string): Promise<string> =>
      ((await db("trigger_queue").where("id", id).first("status")) as { status: string }).status;
    expect(await statusOf(pendingCron)).toBe("skipped");
    expect(await statusOf(processingReport)).toBe("skipped");
    expect(await statusOf(doneCron)).toBe("done");
    expect(await statusOf(pendingEvent)).toBe("pending");
  });

  it("can run again when the legacy tables are already gone", async () => {
    await expect(dropLegacy(db)).resolves.toBeUndefined();
  });
});
