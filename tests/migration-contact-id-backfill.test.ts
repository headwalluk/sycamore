/**
 * Targeted integration test for the M27.2 backfill migration.
 *
 * createTestDb() applies all migrations up-front, so we can't observe
 * backfill behaviour through that path. Instead we walk migrations
 * one at a time: pre-backfill for data insert, then run the target
 * migration in isolation and verify it resolved the contact ids
 * correctly for both gateway and native conversations.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import knex, { type Knex } from "knex";
import { randomUUID } from "node:crypto";

const TARGET_MIGRATION = "20260419110000_add_conversation_contact_id.ts";

const MIGRATION_CONFIG: Knex.MigratorConfig = {
  directory: "./src/db/migrations",
  extension: "ts",
};

async function createBlankDb(): Promise<Knex> {
  return knex({
    client: "better-sqlite3",
    connection: { filename: ":memory:" },
    useNullAsDefault: true,
    pool: {
      afterCreate(
        conn: { pragma: (stmt: string) => unknown },
        done: (err: unknown, conn: unknown) => void,
      ) {
        try {
          conn.pragma("foreign_keys = ON");
          conn.pragma("busy_timeout = 5000");
          done(null, conn);
        } catch (err) {
          done(err, conn);
        }
      },
    },
    migrations: MIGRATION_CONFIG,
  });
}

/** Apply every migration up to (but not including) the target. */
async function migrateUpTo(db: Knex, targetName: string): Promise<void> {
  for (;;) {
    const pending = (await db.migrate.list(MIGRATION_CONFIG))[1] as { file: string }[];
    if (pending.length === 0) {
      throw new Error(`Reached end of migrations without finding target: ${targetName}`);
    }
    if (pending[0].file === targetName) return;
    await db.migrate.up(MIGRATION_CONFIG);
  }
}

describe("M27.2 conversations.contact_id backfill", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createBlankDb();
    await migrateUpTo(db, TARGET_MIGRATION);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("backfills native conversations from the principal's self-contact", async () => {
    const principalId = randomUUID();
    const selfContactId = randomUUID();
    const conversationId = randomUUID();
    const now = new Date().toISOString();

    await db("principals").insert({
      id: principalId,
      kind: "user",
      display_name: "Paul",
      auth_metadata: "{}",
      created_at: now,
    });
    await db("contacts").insert({
      id: selfContactId,
      display_name: "Paul",
      slug: "paul",
      principal_id: principalId,
      bio_path: "paul.md",
      notes: null,
      created_at: now,
      updated_at: now,
      metadata: "{}",
    });
    await db("conversations").insert({
      id: conversationId,
      principal_id: principalId,
      title: "CLI chat",
      model_alias: "default",
      created_at: now,
      updated_at: now,
      status: "active",
      metadata: "{}",
    });

    await db.migrate.up(MIGRATION_CONFIG);

    const conv = await db("conversations").where("id", conversationId).first();
    expect(conv.contact_id).toBe(selfContactId);
  });

  it("backfills gateway conversations from the resolved contact identifier", async () => {
    const principalId = randomUUID();
    const contactId = randomUUID();
    const identifierId = randomUUID();
    const conversationId = randomUUID();
    const now = new Date().toISOString();

    await db("principals").insert({
      id: principalId,
      kind: "user",
      display_name: "Paul",
      auth_metadata: "{}",
      created_at: now,
    });
    await db("contacts").insert({
      id: contactId,
      display_name: "Dave",
      slug: "dave",
      principal_id: null, // external peer, no principal
      bio_path: null,
      notes: null,
      created_at: now,
      updated_at: now,
      metadata: "{}",
    });
    await db("contact_identifiers").insert({
      id: identifierId,
      contact_id: contactId,
      kind: "whatsapp",
      value: "447700900123@s.whatsapp.net",
      label: null,
      is_primary: 1,
      gateway_allowed: 1,
      verified: 0,
      created_at: now,
    });
    await db("conversations").insert({
      id: conversationId,
      principal_id: principalId,
      title: "WhatsApp — Dave",
      model_alias: "default",
      created_at: now,
      updated_at: now,
      status: "active",
      metadata: "{}",
      gateway_kind: "whatsapp",
      gateway_peer_id: "447700900123@s.whatsapp.net",
    });

    await db.migrate.up(MIGRATION_CONFIG);

    const conv = await db("conversations").where("id", conversationId).first();
    expect(conv.contact_id).toBe(contactId);
  });

  it("leaves contact_id NULL when a gateway conversation has no resolving identifier", async () => {
    const principalId = randomUUID();
    const conversationId = randomUUID();
    const now = new Date().toISOString();

    await db("principals").insert({
      id: principalId,
      kind: "user",
      display_name: "Paul",
      auth_metadata: "{}",
      created_at: now,
    });
    await db("conversations").insert({
      id: conversationId,
      principal_id: principalId,
      title: "Orphan gateway convo",
      model_alias: "default",
      created_at: now,
      updated_at: now,
      status: "active",
      metadata: "{}",
      gateway_kind: "whatsapp",
      gateway_peer_id: "447700999999@s.whatsapp.net",
    });

    await db.migrate.up(MIGRATION_CONFIG);

    const conv = await db("conversations").where("id", conversationId).first();
    expect(conv.contact_id).toBeNull();
  });

  it("ignores gateway identifiers that are not gateway_allowed", async () => {
    const principalId = randomUUID();
    const contactId = randomUUID();
    const conversationId = randomUUID();
    const now = new Date().toISOString();

    await db("principals").insert({
      id: principalId,
      kind: "user",
      display_name: "Paul",
      auth_metadata: "{}",
      created_at: now,
    });
    await db("contacts").insert({
      id: contactId,
      display_name: "Blocked",
      slug: "blocked",
      principal_id: null,
      bio_path: null,
      notes: null,
      created_at: now,
      updated_at: now,
      metadata: "{}",
    });
    await db("contact_identifiers").insert({
      id: randomUUID(),
      contact_id: contactId,
      kind: "whatsapp",
      value: "447700900999@s.whatsapp.net",
      label: null,
      is_primary: 1,
      gateway_allowed: 0, // not allowed — inbound shouldn't have created this convo
      verified: 0,
      created_at: now,
    });
    await db("conversations").insert({
      id: conversationId,
      principal_id: principalId,
      title: "Stale pre-gate convo",
      model_alias: "default",
      created_at: now,
      updated_at: now,
      status: "active",
      metadata: "{}",
      gateway_kind: "whatsapp",
      gateway_peer_id: "447700900999@s.whatsapp.net",
    });

    await db.migrate.up(MIGRATION_CONFIG);

    const conv = await db("conversations").where("id", conversationId).first();
    expect(conv.contact_id).toBeNull();
  });
});
