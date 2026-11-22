/**
 * Tests for the self-contact invariant helper + the unique constraint
 * added by the M27.1 migration.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { randomUUID } from "node:crypto";
import { ensureSelfContact } from "../src/contacts/self-contact.js";
import { findContactByPrincipal, resolveContactForConversation } from "../src/contacts/queries.js";
import { createConversation } from "../src/chat/turn-manager.js";
import {
  createTestDb,
  insertPrincipal,
  insertContact,
  insertContactIdentifier,
} from "./helpers/db.js";

describe("ensureSelfContact", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("creates a new self-contact when none exists for the principal", async () => {
    const principalId = await insertPrincipal(db, { display_name: "Paul Faulkner" });

    const contact = await ensureSelfContact(db, {
      id: principalId,
      display_name: "Paul Faulkner",
    });

    expect(contact.principal_id).toBe(principalId);
    expect(contact.display_name).toBe("Paul Faulkner");
    expect(contact.slug).toBe("paul-faulkner");
    expect(contact.bio_path).toBe("paul-faulkner.md");
  });

  it("is idempotent — second call returns the existing contact without inserting a duplicate", async () => {
    const principalId = await insertPrincipal(db, { display_name: "Paul Faulkner" });

    const first = await ensureSelfContact(db, { id: principalId, display_name: "Paul Faulkner" });
    const second = await ensureSelfContact(db, { id: principalId, display_name: "Paul Faulkner" });

    expect(second.id).toBe(first.id);

    const rows = await db("contacts").where("principal_id", principalId);
    expect(rows).toHaveLength(1);
  });

  it("generates unique slugs across different principals with the same display name", async () => {
    const p1 = await insertPrincipal(db, { display_name: "Paul" });
    const p2 = await insertPrincipal(db, { display_name: "Paul" });

    const c1 = await ensureSelfContact(db, { id: p1, display_name: "Paul" });
    const c2 = await ensureSelfContact(db, { id: p2, display_name: "Paul" });

    expect(c1.slug).toBe("paul");
    expect(c2.slug).toBe("paul-2");
  });

  it("works inside a transaction alongside a principal insert", async () => {
    const id = randomUUID();

    await db.transaction(async (trx) => {
      await trx("principals").insert({
        id,
        kind: "user",
        display_name: "Transactional User",
        auth_metadata: "{}",
        created_at: new Date().toISOString(),
      });
      await ensureSelfContact(trx, { id, display_name: "Transactional User" });
    });

    const contact = await findContactByPrincipal(db, id);
    expect(contact).not.toBeNull();
    expect(contact?.display_name).toBe("Transactional User");
  });

  it("rolls back the self-contact when the surrounding transaction fails", async () => {
    const id = randomUUID();

    await expect(
      db.transaction(async (trx) => {
        await trx("principals").insert({
          id,
          kind: "user",
          display_name: "Doomed User",
          auth_metadata: "{}",
          created_at: new Date().toISOString(),
        });
        await ensureSelfContact(trx, { id, display_name: "Doomed User" });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    const principal = await db("principals").where("id", id).first();
    const contact = await findContactByPrincipal(db, id);
    expect(principal).toBeUndefined();
    expect(contact).toBeNull();
  });
});

describe("contacts.principal_id unique constraint (M27.1 migration)", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("rejects a second contact linking to the same principal", async () => {
    const principalId = await insertPrincipal(db);
    await insertContact(db, { principal_id: principalId, slug: "first" });

    await expect(insertContact(db, { principal_id: principalId, slug: "second" })).rejects.toThrow(
      /UNIQUE/i,
    );
  });

  it("allows multiple contacts with principal_id = NULL (external peers)", async () => {
    await insertContact(db, { slug: "dave", principal_id: undefined });
    await insertContact(db, { slug: "alice", principal_id: undefined });

    const rows = await db("contacts").whereNull("principal_id");
    expect(rows.length).toBeGreaterThanOrEqual(2);
  });
});

describe("resolveContactForConversation (M27.3)", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("resolves native conversations to the principal's self-contact", async () => {
    const principalId = await insertPrincipal(db, { display_name: "Paul" });
    const self = await ensureSelfContact(db, { id: principalId, display_name: "Paul" });

    const contact = await resolveContactForConversation(db, {
      kind: "native",
      principalId,
    });

    expect(contact?.id).toBe(self.id);
  });

  it("returns null for a native principal with no self-contact", async () => {
    const principalId = await insertPrincipal(db);

    const contact = await resolveContactForConversation(db, {
      kind: "native",
      principalId,
    });

    expect(contact).toBeNull();
  });

  it("resolves gateway conversations via contact_identifiers", async () => {
    const contactId = await insertContact(db, { slug: "dave", principal_id: undefined });
    await insertContactIdentifier(db, contactId, {
      kind: "whatsapp",
      value: "447700900111@s.whatsapp.net",
      gateway_allowed: 1,
    });

    const contact = await resolveContactForConversation(db, {
      kind: "gateway",
      gatewayKind: "whatsapp",
      gatewayPeerId: "447700900111@s.whatsapp.net",
    });

    expect(contact?.id).toBe(contactId);
  });

  it("returns null for a gateway identifier that isn't gateway_allowed", async () => {
    const contactId = await insertContact(db, { slug: "blocked", principal_id: undefined });
    await insertContactIdentifier(db, contactId, {
      kind: "whatsapp",
      value: "447700900222@s.whatsapp.net",
      gateway_allowed: 0,
    });

    const contact = await resolveContactForConversation(db, {
      kind: "gateway",
      gatewayKind: "whatsapp",
      gatewayPeerId: "447700900222@s.whatsapp.net",
    });

    expect(contact).toBeNull();
  });
});

describe("createConversation auto-resolves contact_id (M27.3)", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("populates contact_id from the principal's self-contact when not provided", async () => {
    const principalId = await insertPrincipal(db, { display_name: "Paul" });
    const self = await ensureSelfContact(db, { id: principalId, display_name: "Paul" });

    const convId = await createConversation(db, {
      principalId,
      title: "Test",
      modelAlias: "default",
      origin: "socket",
    });

    const conv = await db("conversations").where("id", convId).first();
    expect(conv.contact_id).toBe(self.id);
  });

  it("honours an explicit contact_id override", async () => {
    const principalId = await insertPrincipal(db, { display_name: "Paul" });
    await ensureSelfContact(db, { id: principalId, display_name: "Paul" });
    const externalContactId = await insertContact(db, {
      slug: "dave",
      principal_id: undefined,
    });

    const convId = await createConversation(db, {
      principalId,
      title: "Test",
      modelAlias: "default",
      contactId: externalContactId,
      origin: "socket",
    });

    const conv = await db("conversations").where("id", convId).first();
    expect(conv.contact_id).toBe(externalContactId);
  });

  it("leaves contact_id NULL when principal has no self-contact", async () => {
    const principalId = await insertPrincipal(db);

    const convId = await createConversation(db, {
      principalId,
      title: "Test",
      modelAlias: "default",
      origin: "socket",
    });

    const conv = await db("conversations").where("id", convId).first();
    expect(conv.contact_id).toBeNull();
  });

  it("never gives the inner monologue the principal's self-contact (M50)", async () => {
    const principalId = await insertPrincipal(db, { display_name: "Paul" });
    await ensureSelfContact(db, { id: principalId, display_name: "Paul" });

    const convId = await createConversation(db, {
      principalId,
      title: "Inner monologue",
      modelAlias: "default",
      origin: "monologue",
    });

    const conv = await db("conversations").where("id", convId).first();
    expect(conv.contact_id).toBeNull();
  });
});
