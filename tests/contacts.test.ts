import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { toBaseSlug, generateUniqueSlug } from "../src/contacts/slugify.js";
import {
  findContact,
  findContactWithIdentifiers,
  listContacts,
  listContactsWithCounts,
  resolveByIdentifier,
  resolveInboundTrust,
  findIdentifiers,
  findContactByPrincipal,
} from "../src/contacts/queries.js";
import {
  createTestDb,
  insertPrincipal,
  insertContact,
  insertContactIdentifier,
} from "./helpers/db.js";

// ── Slug generation ─────────────────────────────────────────────

describe("toBaseSlug", () => {
  it("converts a simple name to kebab-case", () => {
    expect(toBaseSlug("Paul Faulkner")).toBe("paul-faulkner");
  });

  it("handles a single word", () => {
    expect(toBaseSlug("Mum")).toBe("mum");
  });

  it("strips parenthetical and special characters", () => {
    expect(toBaseSlug("Dave (client at Acme)")).toBe("dave-client-at-acme");
  });

  it("collapses multiple spaces into a single hyphen", () => {
    expect(toBaseSlug("  Spaced  Out  ")).toBe("spaced-out");
  });

  it("strips leading and trailing hyphens", () => {
    expect(toBaseSlug("---hello---")).toBe("hello");
  });

  it("handles names with apostrophes", () => {
    expect(toBaseSlug("O'Brien")).toBe("obrien");
  });

  it("handles names with accented characters by stripping them", () => {
    // Note: simple implementation strips non-ASCII. Acceptable for v1.
    expect(toBaseSlug("José García")).toBe("jos-garca");
  });

  it("returns empty string for whitespace-only input", () => {
    expect(toBaseSlug("   ")).toBe("");
  });
});

describe("generateUniqueSlug", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("returns the base slug when no collision exists", async () => {
    const slug = await generateUniqueSlug(db, "Paul Faulkner");
    expect(slug).toBe("paul-faulkner");
  });

  it("appends -2 when the base slug is taken", async () => {
    await insertContact(db, { slug: "paul-faulkner" });
    const slug = await generateUniqueSlug(db, "Paul Faulkner");
    expect(slug).toBe("paul-faulkner-2");
  });

  it("increments the suffix when multiple collisions exist", async () => {
    await insertContact(db, { slug: "mum" });
    await insertContact(db, { slug: "mum-2", display_name: "Mum 2" });
    const slug = await generateUniqueSlug(db, "Mum");
    expect(slug).toBe("mum-3");
  });

  it("throws on empty display name", async () => {
    await expect(generateUniqueSlug(db, "   ")).rejects.toThrow("Cannot generate slug");
  });
});

// ── Contact queries ─────────────────────────────────────────────

describe("contact queries", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  describe("findContact", () => {
    it("finds a contact by ID", async () => {
      const id = await insertContact(db, { display_name: "Paul" });
      const result = await findContact(db, id);
      expect(result).not.toBeNull();
      expect(result!.display_name).toBe("Paul");
    });

    it("finds a contact by slug", async () => {
      await insertContact(db, { display_name: "Paul", slug: "paul" });
      const result = await findContact(db, "paul");
      expect(result).not.toBeNull();
      expect(result!.display_name).toBe("Paul");
    });

    it("returns null when not found", async () => {
      const result = await findContact(db, "nonexistent");
      expect(result).toBeNull();
    });
  });

  describe("findContactWithIdentifiers", () => {
    it("returns contact with all identifiers", async () => {
      const contactId = await insertContact(db, { slug: "paul" });
      await insertContactIdentifier(db, contactId, {
        kind: "email",
        value: "paul@example.com",
        is_primary: 1,
      });
      await insertContactIdentifier(db, contactId, {
        kind: "phone",
        value: "+447123456789",
      });

      const result = await findContactWithIdentifiers(db, "paul");
      expect(result).not.toBeNull();
      expect(result!.identifiers).toHaveLength(2);
    });

    it("returns empty identifiers array when contact has none", async () => {
      await insertContact(db, { slug: "lonely" });
      const result = await findContactWithIdentifiers(db, "lonely");
      expect(result).not.toBeNull();
      expect(result!.identifiers).toEqual([]);
    });

    it("returns null for nonexistent contact", async () => {
      const result = await findContactWithIdentifiers(db, "nonexistent");
      expect(result).toBeNull();
    });
  });

  describe("listContacts", () => {
    it("returns contacts ordered by display name", async () => {
      await insertContact(db, { display_name: "Zebra", slug: "zebra" });
      await insertContact(db, { display_name: "Alice", slug: "alice" });
      await insertContact(db, { display_name: "Mum", slug: "mum" });

      const results = await listContacts(db);
      expect(results.map((c) => c.display_name)).toEqual(["Alice", "Mum", "Zebra"]);
    });

    it("returns empty array when no contacts exist", async () => {
      const results = await listContacts(db);
      expect(results).toEqual([]);
    });
  });

  describe("listContactsWithCounts", () => {
    it("includes identifier count for each contact", async () => {
      const c1 = await insertContact(db, { display_name: "Alice", slug: "alice" });
      await insertContact(db, { display_name: "Bob", slug: "bob" });
      await insertContactIdentifier(db, c1, { kind: "email", value: "a@example.com" });
      await insertContactIdentifier(db, c1, { kind: "phone", value: "+1111" });
      // Bob has no identifiers.

      const results = await listContactsWithCounts(db);
      const alice = results.find((c) => c.slug === "alice")!;
      const bob = results.find((c) => c.slug === "bob")!;
      expect(alice.identifier_count).toBe(2);
      expect(bob.identifier_count).toBe(0);
    });
  });

  describe("resolveByIdentifier", () => {
    it("resolves an identifier with gateway_allowed = 1", async () => {
      const contactId = await insertContact(db, { slug: "paul" });
      await insertContactIdentifier(db, contactId, {
        kind: "posix_login",
        value: "paul",
        gateway_allowed: 1,
      });

      const result = await resolveByIdentifier(db, "posix_login", "paul");
      expect(result).not.toBeNull();
      expect(result!.contact.slug).toBe("paul");
      expect(result!.identifier.kind).toBe("posix_login");
    });

    it("does not resolve an identifier with gateway_allowed = 0", async () => {
      const contactId = await insertContact(db, { slug: "paul" });
      await insertContactIdentifier(db, contactId, {
        kind: "email",
        value: "paul@example.com",
        gateway_allowed: 0,
      });

      const result = await resolveByIdentifier(db, "email", "paul@example.com");
      expect(result).toBeNull();
    });

    it("returns null for an unknown identifier", async () => {
      const result = await resolveByIdentifier(db, "whatsapp", "+440000000000");
      expect(result).toBeNull();
    });
  });

  describe("resolveInboundTrust (M38)", () => {
    it("returns 'unknown' for an identifier that matches no contact", async () => {
      const result = await resolveInboundTrust(db, "whatsapp", "+440000000000");
      expect(result).toEqual({ tier: "unknown" });
    });

    it("returns 'unlinked' for a known contact with no principal", async () => {
      const contactId = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
      await insertContactIdentifier(db, contactId, {
        kind: "whatsapp",
        value: "447712345670@s.whatsapp.net",
        gateway_allowed: 1,
      });

      const result = await resolveInboundTrust(db, "whatsapp", "447712345670@s.whatsapp.net");
      expect(result.tier).toBe("unlinked");
      if (result.tier !== "unlinked") throw new Error("unreachable");
      expect(result.contact.slug).toBe("elliot");
    });

    it("returns 'linked' with the principalId for a contact linked to a principal", async () => {
      const principalId = await insertPrincipal(db);
      const contactId = await insertContact(db, {
        slug: "sam",
        display_name: "Sam",
        principal_id: principalId,
      });
      await insertContactIdentifier(db, contactId, {
        kind: "whatsapp",
        value: "447789529529@s.whatsapp.net",
        gateway_allowed: 1,
      });

      const result = await resolveInboundTrust(db, "whatsapp", "447789529529@s.whatsapp.net");
      expect(result.tier).toBe("linked");
      if (result.tier !== "linked") throw new Error("unreachable");
      expect(result.principalId).toBe(principalId);
      expect(result.contact.slug).toBe("sam");
    });

    it("resolves regardless of gateway_allowed (inbound trust is principal-linkage)", async () => {
      // Unlike resolveByIdentifier, the gateway_allowed flag does not gate
      // inbound resolution — a linked contact resolves even with the flag off.
      const principalId = await insertPrincipal(db);
      const contactId = await insertContact(db, {
        slug: "sam",
        display_name: "Sam",
        principal_id: principalId,
      });
      await insertContactIdentifier(db, contactId, {
        kind: "whatsapp",
        value: "447789529529@s.whatsapp.net",
        gateway_allowed: 0,
      });

      const result = await resolveInboundTrust(db, "whatsapp", "447789529529@s.whatsapp.net");
      expect(result.tier).toBe("linked");
    });
  });

  describe("findIdentifiers", () => {
    it("returns all identifiers for a contact", async () => {
      const contactId = await insertContact(db);
      await insertContactIdentifier(db, contactId, { kind: "email", value: "a@b.com" });
      await insertContactIdentifier(db, contactId, { kind: "phone", value: "+1234" });

      const results = await findIdentifiers(db, contactId);
      expect(results).toHaveLength(2);
    });

    it("filters by kind when specified", async () => {
      const contactId = await insertContact(db);
      await insertContactIdentifier(db, contactId, { kind: "email", value: "a@b.com" });
      await insertContactIdentifier(db, contactId, { kind: "phone", value: "+1234" });

      const results = await findIdentifiers(db, contactId, "email");
      expect(results).toHaveLength(1);
      expect(results[0].kind).toBe("email");
    });
  });

  describe("findContactByPrincipal", () => {
    it("finds a contact linked to a principal", async () => {
      const principalId = await insertPrincipal(db);
      await insertContact(db, {
        slug: "paul",
        display_name: "Paul",
        principal_id: principalId,
      });

      const result = await findContactByPrincipal(db, principalId);
      expect(result).not.toBeNull();
      expect(result!.slug).toBe("paul");
    });

    it("returns null when no contact is linked to the principal", async () => {
      const principalId = await insertPrincipal(db);
      const result = await findContactByPrincipal(db, principalId);
      expect(result).toBeNull();
    });
  });
});
