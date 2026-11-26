/**
 * Tests for `buildAddressBookRosterBlock` — the system block injected
 * on every Flow A request that gives the agent lightweight awareness
 * of the operator's address book.
 *
 * The contract:
 *   - excludes the current principal (their bio is already in context)
 *   - excludes contacts with no headline (no roster entry yet)
 *   - JIT-regenerates NULL headlines when bios exist (forces the
 *     "I just added Elliot, agent should know now" UX)
 *   - returns null when the rendered block would be empty
 *
 * The LLM is stubbed for the JIT-regen path. Reads against the real
 * SQLite-in-memory DB and a temp address-book directory.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { createTestDb, insertContact, insertPrincipal } from "./helpers/db.js";
import {
  registerProvider,
  clearProviders,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { buildAddressBookRosterBlock } from "../src/contacts/roster.js";

class StubProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  reply: string = "Generated — fallback headline";
  callCount = 0;
  async send(unusedReq: CanonicalRequest): Promise<CanonicalResponse> {
    this.callCount += 1;
    return {
      provider: "anthropic",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text: this.reply }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

const ALIASES = { fast: "anthropic/claude-haiku-4-5" };

async function setHeadline(
  db: Knex,
  contactId: string,
  headline: string | null,
  generatedAt: string | null,
): Promise<void> {
  const meta: Record<string, string> = {};
  if (headline) meta.headline = headline;
  if (generatedAt) meta.headline_generated_at = generatedAt;
  await db("contacts")
    .where("id", contactId)
    .update({ metadata: JSON.stringify(meta) });
}

describe("buildAddressBookRosterBlock", () => {
  let db: Knex;
  let tmp: string;
  let addressBookDir: string;
  let stub: StubProvider;

  beforeEach(async () => {
    db = await createTestDb();
    tmp = mkdtempSync(join(tmpdir(), "sycamore-roster-"));
    addressBookDir = join(tmp, "address-book");
    mkdirSync(addressBookDir, { recursive: true });
    clearProviders();
    stub = new StubProvider();
    registerProvider(stub);
  });

  afterEach(async () => {
    clearProviders();
    await db.destroy();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("returns null when there are no contacts", async () => {
    const block = await buildAddressBookRosterBlock({
      db,
      addressBookDir,
      aliases: ALIASES,
      modelAlias: "fast",
      currentPrincipalId: null,
    });

    expect(block).toBeNull();
  });

  it("excludes the current principal from the roster", async () => {
    const principalId = await insertPrincipal(db);
    const myId = await insertContact(db, {
      slug: "paul",
      display_name: "Paul",
      principal_id: principalId,
    });
    await setHeadline(db, myId, "Paul — operator", new Date().toISOString());

    // Plus another contact who should appear.
    const elliotId = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await setHeadline(db, elliotId, "Elliot — business partner", new Date().toISOString());

    const block = await buildAddressBookRosterBlock({
      db,
      addressBookDir,
      aliases: ALIASES,
      modelAlias: "fast",
      currentPrincipalId: principalId,
    });

    expect(block).not.toBeNull();
    expect(block).not.toContain("Paul — operator");
    expect(block).toContain("Elliot — business partner");
  });

  it("excludes contacts whose headline is missing AND who have no bio", async () => {
    // No bio file, no headline → won't show up in roster.
    await insertContact(db, { slug: "ghost", display_name: "Ghost" });

    const block = await buildAddressBookRosterBlock({
      db,
      addressBookDir,
      aliases: ALIASES,
      modelAlias: "fast",
      currentPrincipalId: null,
    });

    expect(block).toBeNull();
    expect(stub.callCount).toBe(0);
  });

  it("JIT-regenerates a NULL headline when the contact has a bio", async () => {
    // Bio file exists; headline is NULL (e.g. the agent's
    // contact_note_add tool just nulled it).
    writeFileSync(join(addressBookDir, "elliot.md"), "Paul's business partner.");
    await insertContact(db, {
      slug: "elliot",
      display_name: "Elliot",
      bio_path: "elliot.md",
    });

    stub.reply = "Elliot — business partner";

    const block = await buildAddressBookRosterBlock({
      db,
      addressBookDir,
      aliases: ALIASES,
      modelAlias: "fast",
      currentPrincipalId: null,
    });

    expect(stub.callCount).toBe(1);
    expect(block).toContain("Elliot — business partner");
  });

  it("renders multiple contacts as a sorted bullet list", async () => {
    const aliceId = await insertContact(db, { slug: "alice", display_name: "Alice" });
    const bobId = await insertContact(db, { slug: "bob", display_name: "Bob" });
    await setHeadline(db, aliceId, "Alice — friend from uni", new Date().toISOString());
    await setHeadline(db, bobId, "Bob — neighbour", new Date().toISOString());

    const block = await buildAddressBookRosterBlock({
      db,
      addressBookDir,
      aliases: ALIASES,
      modelAlias: "fast",
      currentPrincipalId: null,
    });

    expect(block).not.toBeNull();
    expect(block).toContain("- Alice — friend from uni");
    expect(block).toContain("- Bob — neighbour");
    // Renders the title once and the framing line.
    expect(block).toContain("People in your address book");
  });

  it("survives a JIT regen failure by rendering with the headlines that succeeded", async () => {
    // Two contacts: one with a fresh headline, one with a NULL'd
    // headline whose regen will fail. Only the fresh one shows up.
    const aliceId = await insertContact(db, { slug: "alice", display_name: "Alice" });
    await setHeadline(db, aliceId, "Alice — already summarised", new Date().toISOString());

    writeFileSync(join(addressBookDir, "broken.md"), "Some bio.");
    await insertContact(db, {
      slug: "broken",
      display_name: "Broken Contact",
      bio_path: "broken.md",
    });

    // Make the stub throw so regen fails for "broken".
    stub.send = async () => {
      throw new Error("rate limited");
    };

    const block = await buildAddressBookRosterBlock({
      db,
      addressBookDir,
      aliases: ALIASES,
      modelAlias: "fast",
      currentPrincipalId: null,
    });

    expect(block).not.toBeNull();
    expect(block).toContain("Alice — already summarised");
    expect(block).not.toContain("Broken Contact");
  });
});
