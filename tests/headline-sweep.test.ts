/**
 * Tests for `regenerateStaleHeadlines` — the dream-cycle and JIT-roster
 * sweep that keeps `metadata.headline` fresh across the address book.
 *
 * The matrix we're verifying:
 *   - bio newer than cached `headline_generated_at` → regenerate
 *   - bio matches cached timestamp → skip
 *   - cached headline absent (NULL'd by an agent tool) but bio present
 *     → regenerate
 *   - bio_path null (no bio file) → skip silently
 *   - bio_path set but file missing on disk → skip with warning
 *   - per-contact LLM failure → continues with the rest of the sweep
 *
 * The LLM is stubbed via `registerProvider` (same pattern as
 * `headline-generator.test.ts`), and the bio file's mtime is set
 * explicitly via `utimesSync` so the sweep's mtime comparison is
 * deterministic.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { createTestDb, insertContact } from "./helpers/db.js";
import {
  registerProvider,
  clearProviders,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { regenerateStaleHeadlines } from "../src/contacts/headline-sweep.js";

class StubProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  /** When the LLM is asked, returns whatever's mapped from displayName → reply, or a default. */
  replies: Map<string, string | Error> = new Map();
  defaultReply: string = "Test Contact — generated headline";
  callCount = 0;
  async send(req: CanonicalRequest): Promise<CanonicalResponse> {
    this.callCount += 1;
    const userMsg = String(req.messages[0]?.content ?? "");
    for (const [name, reply] of this.replies) {
      if (userMsg.includes(name)) {
        if (reply instanceof Error) throw reply;
        return {
          provider: "anthropic",
          model: "claude-haiku-4-5",
          content: [{ type: "text", text: reply }],
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
    }
    return {
      provider: "anthropic",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text: this.defaultReply }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

const ALIASES = { fast: "anthropic/claude-haiku-4-5" };

interface BioFixture {
  slug: string;
  displayName: string;
  bioContent: string;
  bioMtime?: Date;
  /** Pre-existing metadata to set after insert. */
  metadata?: Record<string, unknown>;
}

async function setupContact(
  db: Knex,
  addressBookDir: string,
  fixture: BioFixture,
): Promise<string> {
  const bioFilename = `${fixture.slug}.md`;
  const bioFullPath = join(addressBookDir, bioFilename);
  writeFileSync(bioFullPath, fixture.bioContent);
  if (fixture.bioMtime) {
    utimesSync(bioFullPath, fixture.bioMtime, fixture.bioMtime);
  }

  const id = await insertContact(db, {
    display_name: fixture.displayName,
    slug: fixture.slug,
    bio_path: bioFilename,
  });

  if (fixture.metadata) {
    await db("contacts")
      .where("id", id)
      .update({ metadata: JSON.stringify(fixture.metadata) });
  }

  return id;
}

describe("regenerateStaleHeadlines", () => {
  let db: Knex;
  let tmp: string;
  let addressBookDir: string;
  let stub: StubProvider;

  beforeEach(async () => {
    db = await createTestDb();
    tmp = mkdtempSync(join(tmpdir(), "sycamore-headline-sweep-"));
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

  it("regenerates headlines for contacts whose bio is newer than the cached timestamp", async () => {
    const yesterday = new Date(Date.now() - 24 * 3600_000);
    const id = await setupContact(db, addressBookDir, {
      slug: "elliot",
      displayName: "Elliot Cooke",
      bioContent: "Paul's business partner at Headwall.",
      // Bio was modified just now, but the cached headline points at yesterday.
      metadata: {
        headline: "Elliot Cooke — old summary",
        headline_generated_at: yesterday.toISOString(),
      },
    });
    stub.replies.set("Elliot Cooke", "Elliot Cooke — Paul's business partner at Headwall");

    const result = await regenerateStaleHeadlines({
      db,
      aliases: ALIASES,
      modelAlias: "fast",
      addressBookDir,
    });

    expect(result.regenerated).toEqual(["elliot"]);
    expect(result.failed).toEqual([]);

    const after = await db("contacts").where("id", id).first();
    const meta = JSON.parse(after.metadata as string);
    expect(meta.headline).toBe("Elliot Cooke — Paul's business partner at Headwall");
    expect(meta.headline_generated_at).toBeDefined();
  });

  it("skips contacts whose bio mtime matches the cached timestamp", async () => {
    const fixed = new Date("2026-04-20T10:00:00.000Z");
    const id = await setupContact(db, addressBookDir, {
      slug: "stable",
      displayName: "Stable Contact",
      bioContent: "Existing bio.",
      bioMtime: fixed,
      metadata: {
        headline: "Stable Contact — already summarised",
        headline_generated_at: fixed.toISOString(),
      },
    });

    const result = await regenerateStaleHeadlines({
      db,
      aliases: ALIASES,
      modelAlias: "fast",
      addressBookDir,
    });

    expect(result.skipped).toContain("stable");
    expect(result.regenerated).not.toContain("stable");
    expect(stub.callCount).toBe(0);

    const after = await db("contacts").where("id", id).first();
    const meta = JSON.parse(after.metadata as string);
    expect(meta.headline).toBe("Stable Contact — already summarised");
  });

  it("regenerates when the cached headline is absent but the bio is present (NULL'd by tool)", async () => {
    await setupContact(db, addressBookDir, {
      slug: "elliot",
      displayName: "Elliot Cooke",
      bioContent: "Paul's business partner.",
      // No headline / headline_generated_at — simulates an agent tool
      // having NULL'd them after a bio mutation.
    });
    stub.replies.set("Elliot Cooke", "Elliot Cooke — business partner");

    const result = await regenerateStaleHeadlines({
      db,
      aliases: ALIASES,
      modelAlias: "fast",
      addressBookDir,
    });

    expect(result.regenerated).toEqual(["elliot"]);
  });

  it("skips contacts with no bio_path silently (no bio = nothing to summarise)", async () => {
    await insertContact(db, {
      slug: "no-bio",
      display_name: "Bio-less Contact",
      bio_path: undefined,
    });

    const result = await regenerateStaleHeadlines({
      db,
      aliases: ALIASES,
      modelAlias: "fast",
      addressBookDir,
    });

    expect(result.skipped).toContain("no-bio");
    expect(result.regenerated).not.toContain("no-bio");
    expect(stub.callCount).toBe(0);
  });

  it("self-heals contacts whose bio file is missing by clearing bio_path", async () => {
    // bio_path set but no file at that path — simulates an operator
    // deleting the bio file by hand. The sweep should clear bio_path
    // so subsequent sweeps don't re-warn.
    const ghostId = await insertContact(db, {
      slug: "ghost",
      display_name: "Ghost Contact",
      bio_path: "ghost.md",
    });

    const result = await regenerateStaleHeadlines({
      db,
      aliases: ALIASES,
      modelAlias: "fast",
      addressBookDir,
    });

    expect(result.skipped).toContain("ghost");
    expect(result.failed).not.toContain("ghost");
    expect(stub.callCount).toBe(0);

    // bio_path was cleared so the next sweep skips silently rather
    // than re-stat'ing a missing file every time.
    const after = await db("contacts").where("id", ghostId).first();
    expect(after.bio_path).toBeNull();
  });

  it("continues the sweep when one contact's LLM call fails", async () => {
    await setupContact(db, addressBookDir, {
      slug: "alice",
      displayName: "Alice",
      bioContent: "Alice's bio.",
    });
    await setupContact(db, addressBookDir, {
      slug: "bob",
      displayName: "Bob",
      bioContent: "Bob's bio.",
    });

    stub.replies.set("Alice", new Error("rate limited"));
    stub.replies.set("Bob", "Bob — colleague");

    const result = await regenerateStaleHeadlines({
      db,
      aliases: ALIASES,
      modelAlias: "fast",
      addressBookDir,
    });

    expect(result.failed).toEqual(["alice"]);
    expect(result.regenerated).toEqual(["bob"]);
  });

  it("preserves other metadata fields when persisting the new headline", async () => {
    const id = await setupContact(db, addressBookDir, {
      slug: "paul",
      displayName: "Paul Faulkner",
      bioContent: "...",
      metadata: { dob: "1978-02-14", custom_field: "preserved" },
    });

    await regenerateStaleHeadlines({
      db,
      aliases: ALIASES,
      modelAlias: "fast",
      addressBookDir,
    });

    const after = await db("contacts").where("id", id).first();
    const meta = JSON.parse(after.metadata as string);
    expect(meta.dob).toBe("1978-02-14");
    expect(meta.custom_field).toBe("preserved");
    expect(meta.headline).toBeDefined();
  });
});
