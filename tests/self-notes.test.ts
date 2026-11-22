import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import {
  claimPendingNotes,
  countNotesFromConversationSince,
  countPendingNotes,
  countStalePendingNotes,
  insertSelfNote,
  selfNoteStatsSince,
  sweepConsumedNotes,
} from "../src/monologue/notes.js";
import { sweepSelfNotes } from "../src/monologue/housekeeping.js";
import { createTestDb } from "./helpers/db.js";

describe("self notes", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await db.destroy();
  });

  async function note(text: string, conversationId: string, createdAt: string): Promise<string> {
    return insertSelfNote(db, {
      text,
      sourceConversationId: conversationId,
      sourceContactId: "contact-1",
      createdAt,
    });
  }

  it("counts notes per source conversation within a window", async () => {
    await note("a", "conv-1", "2026-09-27T10:00:00.000Z");
    await note("b", "conv-1", "2026-09-28T10:00:00.000Z");
    await note("c", "conv-2", "2026-09-28T11:00:00.000Z");

    expect(await countNotesFromConversationSince(db, "conv-1", "2026-09-28T00:00:00.000Z")).toBe(1);
    expect(await countPendingNotes(db)).toBe(3);
  });

  it("claims every unread note oldest first, and a second claim gets nothing", async () => {
    await note("second", "conv-1", "2026-09-28T11:00:00.000Z");
    await note("first", "conv-2", "2026-09-28T10:00:00.000Z");

    const claimed = await claimPendingNotes(db, "mono-1", "2026-09-28T12:00:00.000Z");
    expect(claimed.map((n) => n.text)).toEqual(["first", "second"]);
    expect(claimed[0]).toMatchObject({
      sourceConversationId: "conv-2",
      sourceContactId: "contact-1",
      consumedAt: "2026-09-28T12:00:00.000Z",
      consumedByConversationId: "mono-1",
    });

    expect(await claimPendingNotes(db, "mono-2")).toEqual([]);
    expect(await countPendingNotes(db)).toBe(0);
  });

  it("sweeps only consumed notes older than the cut-off", async () => {
    await note("old", "conv-1", "2026-09-01T10:00:00.000Z");
    await claimPendingNotes(db, "mono-1", "2026-09-01T12:00:00.000Z");
    await note("recent", "conv-1", "2026-09-27T10:00:00.000Z");
    await claimPendingNotes(db, "mono-1", "2026-09-27T12:00:00.000Z");
    await note("unread", "conv-1", "2026-09-01T10:00:00.000Z");

    expect(await sweepConsumedNotes(db, "2026-09-14T00:00:00.000Z")).toBe(1);
    const remaining = (await db("self_notes").select("text")) as { text: string }[];
    expect(remaining.map((r) => r.text).sort()).toEqual(["recent", "unread"]);
  });

  it("counts unread notes older than the cut-off as stale", async () => {
    await note("stale", "conv-1", "2026-09-25T10:00:00.000Z");
    await note("fresh", "conv-1", "2026-09-28T10:00:00.000Z");
    expect(await countStalePendingNotes(db, "2026-09-26T12:00:00.000Z")).toBe(1);
  });

  it("reports written, consumed, pending and the busiest sources for a window", async () => {
    await note("a", "conv-1", "2026-09-28T09:00:00.000Z");
    await note("b", "conv-1", "2026-09-28T09:30:00.000Z");
    await note("c", "conv-2", "2026-09-28T10:00:00.000Z");
    await claimPendingNotes(db, "mono-1", "2026-09-28T11:00:00.000Z");
    await note("d", "conv-2", "2026-09-28T12:00:00.000Z");

    const stats = await selfNoteStatsSince(db, "2026-09-28T00:00:00.000Z", 1);
    expect(stats).toEqual({
      written: 4,
      consumed: 3,
      pending: 1,
      topSources: [{ conversationId: "conv-1", notes: 2 }],
    });
  });
});

describe("self_notes housekeeping", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await db.destroy();
  });

  const NOW = new Date("2026-09-28T12:00:00.000Z");

  async function seed(): Promise<void> {
    await insertSelfNote(db, {
      text: "old, read",
      sourceConversationId: "conv-1",
      sourceContactId: null,
      createdAt: "2026-09-01T10:00:00.000Z",
    });
    await claimPendingNotes(db, "mono-1", "2026-09-01T11:00:00.000Z");
    await insertSelfNote(db, {
      text: "stale, unread",
      sourceConversationId: "conv-1",
      sourceContactId: null,
      createdAt: "2026-09-25T10:00:00.000Z",
    });
    await insertSelfNote(db, {
      text: "today",
      sourceConversationId: "conv-2",
      sourceContactId: null,
      createdAt: "2026-09-28T09:00:00.000Z",
    });
  }

  it("previews without deleting, then deletes old consumed notes and reports the day", async () => {
    await seed();
    const options = { retentionDays: 14, staleAfterHours: 48, now: NOW };

    const preview = await sweepSelfNotes(db, { ...options, dryRun: true });
    expect(preview.removed).toBe(1);
    expect(await db("self_notes").count({ n: "*" }).first()).toEqual({ n: 3 });

    const result = await sweepSelfNotes(db, { ...options, dryRun: false });
    expect(result).toEqual({
      removed: 1,
      stale: 1,
      lastDay: {
        written: 1,
        consumed: 0,
        pending: 2,
        topSources: [{ conversationId: "conv-2", notes: 1 }],
      },
    });
    expect(await db("self_notes").count({ n: "*" }).first()).toEqual({ n: 2 });
  });
});
