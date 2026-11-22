import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import knex from "knex";
import {
  runMigrations,
  recoverInflightTurns,
  resolveOperatorPrincipal,
} from "../src/db/bootstrap.js";
import { findContactByPrincipal } from "../src/contacts/queries.js";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";

const DEV_PRINCIPAL_ID = "00000000-0000-0000-0000-000000000001";

describe("recoverInflightTurns", () => {
  let db: Knex;
  let conversationId: string;

  beforeEach(async () => {
    db = await createTestDb();
    const principalId = await insertPrincipal(db);
    conversationId = await insertConversation(db, principalId);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("returns 0 when there are no in-flight turns", async () => {
    // Insert a completed turn — should not be touched.
    await insertTurn(db, conversationId, 1, {
      completed_at: new Date().toISOString(),
    });

    const count = await recoverInflightTurns(db);
    expect(count).toBe(0);
  });

  it("marks a single in-flight turn as failed", async () => {
    const turnId = await insertTurn(db, conversationId, 1);
    // Default insertTurn leaves completed_at as null (in-flight).

    const count = await recoverInflightTurns(db);
    expect(count).toBe(1);

    const turn = await db("turns").where("id", turnId).first();
    expect(turn.completed_at).not.toBeNull();
    const blocks = JSON.parse(turn.assistant_blocks as string) as Array<{
      type: string;
      text: string;
    }>;
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toContain("interrupted by server shutdown or crash");
  });

  it("marks multiple in-flight turns as failed", async () => {
    await insertTurn(db, conversationId, 1);
    await insertTurn(db, conversationId, 2);
    await insertTurn(db, conversationId, 3);

    const count = await recoverInflightTurns(db);
    expect(count).toBe(3);
  });

  it("does not touch already-completed turns", async () => {
    const completedAt = "2026-04-12T10:00:00.000Z";
    const completedId = await insertTurn(db, conversationId, 1, { completed_at: completedAt });
    await insertTurn(db, conversationId, 2); // in-flight

    const count = await recoverInflightTurns(db);
    expect(count).toBe(1);

    // The completed turn is unchanged.
    const completed = await db("turns").where("id", completedId).first();
    expect(completed.completed_at).toBe(completedAt);
    expect(completed.assistant_blocks).toBe("[]");
  });

  it("is idempotent — second call finds nothing to recover", async () => {
    await insertTurn(db, conversationId, 1);

    const first = await recoverInflightTurns(db);
    expect(first).toBe(1);

    const second = await recoverInflightTurns(db);
    expect(second).toBe(0);
  });

  it("returns 0 on an empty turns table", async () => {
    const count = await recoverInflightTurns(db);
    expect(count).toBe(0);
  });
});

describe("resolveOperatorPrincipal", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("seeds the Developer principal AND its self-contact on an empty dev DB", async () => {
    const id = await resolveOperatorPrincipal(db, "development");

    expect(id).toBe(DEV_PRINCIPAL_ID);
    const contact = await findContactByPrincipal(db, DEV_PRINCIPAL_ID);
    expect(contact).not.toBeNull();
    expect(contact?.display_name).toBe("Developer");
  });

  it("is idempotent — second call returns the same id and does not duplicate the self-contact", async () => {
    const first = await resolveOperatorPrincipal(db, "development");
    const second = await resolveOperatorPrincipal(db, "development");
    expect(second).toBe(first);

    const contacts = await db("contacts").where("principal_id", DEV_PRINCIPAL_ID);
    expect(contacts).toHaveLength(1);
  });

  it("prefers a non-Developer principal in dev when one exists", async () => {
    const operatorId = await insertPrincipal(db, { display_name: "Paul Faulkner" });

    const resolved = await resolveOperatorPrincipal(db, "development");
    expect(resolved).toBe(operatorId);
    expect(resolved).not.toBe(DEV_PRINCIPAL_ID);
  });

  it("backfills a missing self-contact for an existing Developer row", async () => {
    // Simulate a rolled-back backfill: Developer exists but has no paired contact.
    await insertPrincipal(db, {
      id: DEV_PRINCIPAL_ID,
      display_name: "Developer",
    });
    expect(await findContactByPrincipal(db, DEV_PRINCIPAL_ID)).toBeNull();

    const resolved = await resolveOperatorPrincipal(db, "development");
    expect(resolved).toBe(DEV_PRINCIPAL_ID);

    const contact = await findContactByPrincipal(db, DEV_PRINCIPAL_ID);
    expect(contact).not.toBeNull();
  });

  it("throws in production when no principals exist", async () => {
    await expect(resolveOperatorPrincipal(db, "production")).rejects.toThrow(/No principals exist/);
  });

  it("returns the only principal in production", async () => {
    const id = await insertPrincipal(db, { display_name: "Prod User" });
    const resolved = await resolveOperatorPrincipal(db, "production");
    expect(resolved).toBe(id);
  });

  it("prefers a real principal over an older Developer seed in production", async () => {
    await insertPrincipal(db, {
      id: DEV_PRINCIPAL_ID,
      display_name: "Developer",
      created_at: "2026-04-12T11:22:38.914Z",
    });
    const operatorId = await insertPrincipal(db, {
      display_name: "Sam Carter",
      created_at: "2026-04-13T08:23:38.588Z",
    });

    const resolved = await resolveOperatorPrincipal(db, "production");
    expect(resolved).toBe(operatorId);
  });

  it("picks the earliest-created user principal, whatever order the rows were inserted in", async () => {
    const laterId = await insertPrincipal(db, {
      display_name: "Robin",
      created_at: "2026-05-01T09:00:00.000Z",
    });
    const earlierId = await insertPrincipal(db, {
      display_name: "Sam Carter",
      created_at: "2026-04-01T09:00:00.000Z",
    });

    for (const env of ["production", "development"]) {
      const resolved = await resolveOperatorPrincipal(db, env);
      expect(resolved).toBe(earlierId);
      expect(resolved).not.toBe(laterId);
    }
  });

  it("prefers a user principal over an older gateway principal", async () => {
    await insertPrincipal(db, {
      kind: "gateway",
      display_name: "Larkspur gateway",
      created_at: "2026-04-01T09:00:00.000Z",
    });
    const userId = await insertPrincipal(db, {
      display_name: "Sam Carter",
      created_at: "2026-04-02T09:00:00.000Z",
    });

    const resolved = await resolveOperatorPrincipal(db, "production");
    expect(resolved).toBe(userId);
  });

  it("falls back to the Developer seed in production when it's the only principal", async () => {
    await insertPrincipal(db, { id: DEV_PRINCIPAL_ID, display_name: "Developer" });
    const resolved = await resolveOperatorPrincipal(db, "production");
    expect(resolved).toBe(DEV_PRINCIPAL_ID);
  });
});

describe("runMigrations in production", () => {
  it("reports pending migrations without applying them", async () => {
    // A fresh, unmigrated database: every migration is pending.
    const db = knex({
      client: "better-sqlite3",
      connection: { filename: ":memory:" },
      useNullAsDefault: true,
      migrations: { directory: "./src/db/migrations", extension: "ts" },
    });
    try {
      await runMigrations(db, "production");
      const [, pending] = (await db.migrate.list()) as [unknown[], unknown[]];
      expect(pending.length).toBeGreaterThan(0);
      expect(await db.schema.hasTable("catalog_reads")).toBe(false);
    } finally {
      await db.destroy();
    }
  });
});
