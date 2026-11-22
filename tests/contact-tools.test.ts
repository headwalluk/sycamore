/**
 * Tests for the read-side address-book tools: `contact_search` and
 * `contact_show`. (`contact_note_add` lives in
 * `tests/contact-note-add.test.ts` because it has its own write-path
 * matrix to verify.)
 *
 * Critical contract these tools must hold:
 *   - identifier *kinds* are returned, but not values. Phone numbers,
 *     email addresses, and JIDs never enter LLM context.
 *   - the agent works in slugs / contact_ids; downstream send tools
 *     resolve identifier values server-side.
 *
 * If any of these assertions ever loosen, that's a privacy regression
 * and should fail loudly.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import {
  createTestDb,
  insertContact,
  insertContactIdentifier,
  insertPrincipal,
} from "./helpers/db.js";
import { createContactSearchTool } from "../src/tools/contact-search.js";
import { createContactShowTool } from "../src/tools/contact-show.js";
import type { ToolContext } from "../src/tools/types.js";

const TEST_CONTEXT: ToolContext = { env: "test", flow: "conversation" };

async function setHeadline(db: Knex, contactId: string, headline: string): Promise<void> {
  await db("contacts")
    .where("id", contactId)
    .update({ metadata: JSON.stringify({ headline }) });
}

describe("contact_search", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("returns every contact when query is empty", async () => {
    await insertContact(db, { slug: "alice", display_name: "Alice" });
    await insertContact(db, { slug: "bob", display_name: "Bob" });

    const tool = createContactSearchTool({ db });
    const result = await tool.handler({}, TEST_CONTEXT);

    expect(result.success).toBe(true);
    expect(result.content.matches).toHaveLength(2);
    const slugs = result.content.matches.map((m) => m.slug).sort();
    expect(slugs).toEqual(["alice", "bob"]);
  });

  it("filters by case-insensitive name fragment", async () => {
    await insertContact(db, { slug: "alice", display_name: "Alice Lin" });
    await insertContact(db, { slug: "bob", display_name: "Bob Smith" });
    await insertContact(db, { slug: "carol", display_name: "Carol Jones" });

    const tool = createContactSearchTool({ db });
    const result = await tool.handler({ query: "ALI" }, TEST_CONTEXT);

    expect(result.content.matches).toHaveLength(1);
    expect(result.content.matches[0].slug).toBe("alice");
  });

  it("filters by slug fragment too", async () => {
    await insertContact(db, { slug: "elliot-cooke", display_name: "Elliot" });
    await insertContact(db, { slug: "alice", display_name: "Alice" });

    const tool = createContactSearchTool({ db });
    const result = await tool.handler({ query: "cooke" }, TEST_CONTEXT);

    expect(result.content.matches).toHaveLength(1);
    expect(result.content.matches[0].slug).toBe("elliot-cooke");
  });

  it("returns identifier KINDS but not values", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await insertContactIdentifier(db, id, {
      kind: "email",
      value: "elliot@example.com",
    });
    await insertContactIdentifier(db, id, {
      kind: "whatsapp",
      value: "447712345670@s.whatsapp.net",
    });

    const tool = createContactSearchTool({ db });
    const result = await tool.handler({}, TEST_CONTEXT);

    const entry = result.content.matches[0];
    expect(entry.identifier_kinds).toEqual(["email", "whatsapp"]);
    // No identifier value should appear anywhere in the JSON-serialised result.
    const serialised = JSON.stringify(result.content);
    expect(serialised).not.toContain("elliot@example.com");
    expect(serialised).not.toContain("447712345670");
  });

  it("dedupes identifier kinds when a contact has multiple of the same kind", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await insertContactIdentifier(db, id, { kind: "email", value: "work@example.com" });
    await insertContactIdentifier(db, id, { kind: "email", value: "home@example.com" });

    const tool = createContactSearchTool({ db });
    const result = await tool.handler({}, TEST_CONTEXT);

    expect(result.content.matches[0].identifier_kinds).toEqual(["email"]);
  });

  it("surfaces the headline when set, null otherwise", async () => {
    const id1 = await insertContact(db, { slug: "with", display_name: "With Headline" });
    await setHeadline(db, id1, "With Headline — friend");
    await insertContact(db, { slug: "without", display_name: "Without Headline" });

    const tool = createContactSearchTool({ db });
    const result = await tool.handler({}, TEST_CONTEXT);

    const withMatch = result.content.matches.find((m) => m.slug === "with");
    const withoutMatch = result.content.matches.find((m) => m.slug === "without");
    expect(withMatch?.headline).toBe("With Headline — friend");
    expect(withoutMatch?.headline).toBeNull();
  });

  it("reports has_bio based on bio_path presence", async () => {
    await insertContact(db, { slug: "with", display_name: "With Bio", bio_path: "with.md" });
    await insertContact(db, { slug: "without", display_name: "Without Bio" });

    const tool = createContactSearchTool({ db });
    const result = await tool.handler({}, TEST_CONTEXT);

    const withMatch = result.content.matches.find((m) => m.slug === "with");
    const withoutMatch = result.content.matches.find((m) => m.slug === "without");
    expect(withMatch?.has_bio).toBe(true);
    expect(withoutMatch?.has_bio).toBe(false);
  });
});

describe("contact_show", () => {
  let db: Knex;
  let tmp: string;
  let addressBookDir: string;

  beforeEach(async () => {
    db = await createTestDb();
    tmp = mkdtempSync(join(tmpdir(), "sycamore-contact-show-"));
    addressBookDir = join(tmp, "address-book");
    mkdirSync(addressBookDir, { recursive: true });
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("returns full record for an existing contact", async () => {
    writeFileSync(join(addressBookDir, "elliot.md"), "Paul's business partner.");
    const id = await insertContact(db, {
      slug: "elliot",
      display_name: "Elliot Cooke",
      bio_path: "elliot.md",
    });
    await db("contacts")
      .where("id", id)
      .update({
        metadata: JSON.stringify({
          headline: "Elliot Cooke — business partner",
          dob: "1980-05-15",
        }),
      });
    await insertContactIdentifier(db, id, { kind: "email", value: "elliot@example.com" });

    const tool = createContactShowTool({ db, addressBookDir });
    const result = await tool.handler({ slug: "elliot" }, TEST_CONTEXT);

    expect(result.success).toBe(true);
    expect(result.content.slug).toBe("elliot");
    expect(result.content.display_name).toBe("Elliot Cooke");
    expect(result.content.headline).toBe("Elliot Cooke — business partner");
    expect(result.content.dob).toBe("1980-05-15");
    expect(result.content.has_bio).toBe(true);
    expect(result.content.bio).toBe("Paul's business partner.");
    expect(result.content.identifier_kinds).toEqual(["email"]);
  });

  it("never includes identifier values in the response (privacy contract)", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await insertContactIdentifier(db, id, { kind: "email", value: "elliot@example.com" });
    await insertContactIdentifier(db, id, {
      kind: "whatsapp",
      value: "447712345670@s.whatsapp.net",
    });

    const tool = createContactShowTool({ db, addressBookDir });
    const result = await tool.handler({ slug: "elliot" }, TEST_CONTEXT);

    const serialised = JSON.stringify(result.content);
    expect(serialised).not.toContain("elliot@example.com");
    expect(serialised).not.toContain("447712345670");
  });

  it("returns an error result for an unknown slug", async () => {
    const tool = createContactShowTool({ db, addressBookDir });
    const result = await tool.handler({ slug: "ghost" }, TEST_CONTEXT);

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("not_found");
  });

  it("rejects an empty slug as missing input", async () => {
    const tool = createContactShowTool({ db, addressBookDir });
    const result = await tool.handler({ slug: "  " }, TEST_CONTEXT);

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("missing_slug");
  });

  it("reports principal_linked correctly", async () => {
    const principalId = await insertPrincipal(db);
    await insertContact(db, {
      slug: "linked",
      display_name: "Linked",
      principal_id: principalId,
    });
    await insertContact(db, { slug: "unlinked", display_name: "Unlinked" });

    const tool = createContactShowTool({ db, addressBookDir });
    const linked = await tool.handler({ slug: "linked" }, TEST_CONTEXT);
    const unlinked = await tool.handler({ slug: "unlinked" }, TEST_CONTEXT);

    expect(linked.content.principal_linked).toBe(true);
    expect(unlinked.content.principal_linked).toBe(false);
  });

  it("returns null bio when the contact has no bio file on disk", async () => {
    await insertContact(db, {
      slug: "elliot",
      display_name: "Elliot",
      bio_path: "elliot.md",
    });
    // No file written.

    const tool = createContactShowTool({ db, addressBookDir });
    const result = await tool.handler({ slug: "elliot" }, TEST_CONTEXT);

    expect(result.content.has_bio).toBe(true); // bio_path is set in DB
    expect(result.content.bio).toBeNull(); // but file isn't there
  });

  it("looks up by UUID as well as slug", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });

    const tool = createContactShowTool({ db, addressBookDir });
    const result = await tool.handler({ slug: id }, TEST_CONTEXT);

    expect(result.success).toBe(true);
    expect(result.content.slug).toBe("elliot");
  });
});
