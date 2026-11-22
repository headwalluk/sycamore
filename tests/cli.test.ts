import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import {
  createTestDb,
  insertPrincipal,
  insertConversation,
  insertTurn,
  insertApiKey,
  insertTriggerQueueEntry,
} from "./helpers/db.js";
import { table, kv, truncate, relativeTime, shortId } from "../src/cli/format.js";

// ── Format utilities ─────────────────────────────────────────────

describe("CLI format utilities", () => {
  describe("table", () => {
    it("renders aligned columns with uppercased headers", () => {
      const output = table(
        ["Name", "Age"],
        [
          ["Alice", "30"],
          ["Bob", "7"],
        ],
      );
      expect(output).toContain("NAME");
      expect(output).toContain("AGE");
      expect(output).toContain("Alice");
      expect(output).toContain("Bob");
    });

    it("handles empty rows", () => {
      const output = table(["Name"], []);
      expect(output).toBe("NAME");
    });
  });

  describe("kv", () => {
    it("renders aligned key-value pairs", () => {
      const output = kv([
        ["Name", "Alice"],
        ["Age", "30"],
      ]);
      expect(output).toContain("Name");
      expect(output).toContain("Alice");
      expect(output).toContain("Age");
      expect(output).toContain("30");
    });
  });

  describe("truncate", () => {
    it("leaves short text unchanged", () => {
      expect(truncate("hello", 10)).toBe("hello");
    });

    it("truncates long text with ellipsis", () => {
      expect(truncate("hello world", 8)).toBe("hello...");
    });

    it("handles exact length", () => {
      expect(truncate("hello", 5)).toBe("hello");
    });
  });

  describe("relativeTime", () => {
    it("shows 'just now' for recent timestamps", () => {
      expect(relativeTime(new Date().toISOString())).toBe("just now");
    });

    it("shows minutes for timestamps within an hour", () => {
      const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      expect(relativeTime(fiveMinAgo)).toBe("5 minutes ago");
    });

    it("shows hours for timestamps within a day", () => {
      const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
      expect(relativeTime(threeHoursAgo)).toBe("3 hours ago");
    });

    it("shows days for timestamps within a month", () => {
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
      expect(relativeTime(twoDaysAgo)).toBe("2 days ago");
    });

    it("shows date for timestamps older than 30 days", () => {
      const result = relativeTime("2020-01-15T12:00:00.000Z");
      expect(result).toBe("2020-01-15");
    });

    it("shows future timestamps as 'in …' rather than 'in the future'", () => {
      const inFourMinutes = new Date(Date.now() + 4 * 60 * 1000 + 5000).toISOString();
      expect(relativeTime(inFourMinutes)).toBe("in 4 minutes");
    });
  });

  describe("shortId", () => {
    it("returns first 8 characters of a UUID", () => {
      expect(shortId("ad2760b4-325e-477a-bc08-c4df67ed0f16")).toBe("ad2760b4");
    });
  });
});

// ── api_keys migration ───────────────────────────────────────────

describe("api_keys migration", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("creates the api_keys table", async () => {
    expect(await db.schema.hasTable("api_keys")).toBe(true);
  });

  it("has all expected columns", async () => {
    const cols = await db("api_keys").columnInfo();
    const names = Object.keys(cols);
    expect(names).toContain("id");
    expect(names).toContain("principal_id");
    expect(names).toContain("key_id");
    expect(names).toContain("key_hash");
    expect(names).toContain("scopes");
    expect(names).toContain("label");
    expect(names).toContain("created_at");
    expect(names).toContain("expires_at");
    expect(names).toContain("last_used_at");
    expect(names).toContain("revoked_at");
    expect(names).toContain("metadata");
  });

  it("enforces FK on principal_id", async () => {
    await expect(insertApiKey(db, "nonexistent-principal")).rejects.toThrow();
  });

  it("enforces unique key_id", async () => {
    const principalId = await insertPrincipal(db);
    await insertApiKey(db, principalId, { key_id: "syc_dev_duplicate" });
    await expect(insertApiKey(db, principalId, { key_id: "syc_dev_duplicate" })).rejects.toThrow();
  });

  it("defaults metadata to empty JSON", async () => {
    const principalId = await insertPrincipal(db);
    const id = await insertApiKey(db, principalId);
    const row = await db("api_keys").where("id", id).first();
    expect(row.metadata).toBe("{}");
  });
});

// ── Principal operations ─────────────────────────────────────────

describe("principal operations via DB", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("lists principals ordered by created_at", async () => {
    await insertPrincipal(db, { display_name: "Alice", created_at: "2026-01-01T00:00:00.000Z" });
    await insertPrincipal(db, { display_name: "Bob", created_at: "2026-01-02T00:00:00.000Z" });

    const rows = await db("principals").orderBy("created_at", "asc");
    expect(rows).toHaveLength(2);
    expect(rows[0].display_name).toBe("Alice");
    expect(rows[1].display_name).toBe("Bob");
  });

  it("creates a principal with correct fields", async () => {
    const id = await insertPrincipal(db, { kind: "gateway", display_name: "Monitor Bot" });
    const row = await db("principals").where("id", id).first();
    expect(row.kind).toBe("gateway");
    expect(row.display_name).toBe("Monitor Bot");
  });

  it("deletes a principal", async () => {
    const id = await insertPrincipal(db);
    await db("principals").where("id", id).delete();
    const row = await db("principals").where("id", id).first();
    expect(row).toBeUndefined();
  });
});

// ── API key operations ───────────────────────────────────────────

describe("API key operations via DB", () => {
  let db: Knex;
  let principalId: string;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("lists active API keys excluding revoked", async () => {
    await insertApiKey(db, principalId, { label: "Active" });
    await insertApiKey(db, principalId, {
      label: "Revoked",
      revoked_at: new Date().toISOString(),
    });

    const active = await db("api_keys").where("principal_id", principalId).whereNull("revoked_at");
    expect(active).toHaveLength(1);
    expect(active[0].label).toBe("Active");
  });

  it("revokes a key by setting revoked_at", async () => {
    const id = await insertApiKey(db, principalId, { key_id: "syc_dev_torevoke" });
    await db("api_keys").where("id", id).update({ revoked_at: new Date().toISOString() });

    const row = await db("api_keys").where("id", id).first();
    expect(row.revoked_at).not.toBeNull();
  });

  it("stores scopes as JSON array", async () => {
    const id = await insertApiKey(db, principalId, {
      scopes: '["chat","events.post"]',
    });
    const row = await db("api_keys").where("id", id).first();
    const scopes = JSON.parse(row.scopes as string) as string[];
    expect(scopes).toEqual(["chat", "events.post"]);
  });
});

// ── Conversation listing ─────────────────────────────────────────

describe("conversation listing via DB", () => {
  let db: Knex;
  let principalId: string;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("lists conversations with turn counts", async () => {
    const convId = await insertConversation(db, principalId, { title: "Test Chat" });
    await insertTurn(db, convId, 1, { completed_at: new Date().toISOString() });
    await insertTurn(db, convId, 2, { completed_at: new Date().toISOString() });

    const conversations = await db("conversations").where("principal_id", principalId).select("*");
    expect(conversations).toHaveLength(1);
    expect(conversations[0].title).toBe("Test Chat");

    const turnCount = await db("turns")
      .where("conversation_id", convId)
      .count("* as count")
      .first();
    expect(turnCount?.count).toBe(2);
  });
});

// ── Trigger queue listing ────────────────────────────────────────

describe("trigger queue listing via DB", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("lists triggers filtered by status", async () => {
    await insertTriggerQueueEntry(db, { status: "pending" });
    await insertTriggerQueueEntry(db, { status: "done" });
    await insertTriggerQueueEntry(db, { status: "failed" });

    const pending = await db("trigger_queue").where("status", "pending");
    expect(pending).toHaveLength(1);

    const all = await db("trigger_queue");
    expect(all).toHaveLength(3);
  });

  it("shows trigger details including payload", async () => {
    const payload = '{"kind":"human","text":"hello from trigger"}';
    const id = await insertTriggerQueueEntry(db, { payload });

    const row = await db("trigger_queue").where("id", id).first();
    expect(row.payload).toBe(payload);
    const parsed = JSON.parse(row.payload as string) as { kind: string; text: string };
    expect(parsed.kind).toBe("human");
  });
});
