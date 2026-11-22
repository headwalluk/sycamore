/**
 * Tests for the additions to `sycamore contact set` and the
 * `set-id` (alias: `set-flags`) command shipped in v0.32.6.
 *
 * Goals:
 *   - `set --name` updates display_name AND clears the cached headline.
 *   - `set --name ""` is rejected as missing input.
 *   - `set --name` preserves DOB and other metadata keys.
 *   - `set-id --label "..."` and `set-id --label ""` work as expected.
 *   - `set-id` (the new name) and `set-flags` (the legacy alias) behave
 *     identically.
 *
 * The CLI is exercised via Commander's `parseAsync` rather than a
 * subprocess — fast, deterministic, and lets us share the in-memory
 * DB. console.log / console.error are silenced; assertions read state
 * back from the DB directly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import type { Knex } from "knex";
import { createTestDb, insertContact, insertContactIdentifier } from "./helpers/db.js";
import { registerContactCommands } from "../src/cli/commands/contact.js";

function makeProgram(db: Knex): Command {
  const program = new Command();
  // Commander writes errors to process.stdout/stderr by default and
  // calls process.exit on parse errors. Override both so a failed
  // parse doesn't kill the test runner.
  program.exitOverride();
  program.configureOutput({
    writeOut: () => {},
    writeErr: () => {},
  });
  registerContactCommands(program, db);
  return program;
}

async function run(program: Command, args: string[]): Promise<void> {
  // Commander's parseAsync expects a full argv. The first two entries
  // are conventionally node + script.
  await program.parseAsync(["node", "test", ...args]);
}

describe("sycamore contact set --name", () => {
  let db: Knex;
  let program: Command;

  beforeEach(async () => {
    db = await createTestDb();
    program = makeProgram(db);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.destroy();
  });

  it("updates display_name", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await run(program, ["contact", "set", "elliot", "--name", "Elliot Cooke"]);
    const after = await db("contacts").where("id", id).first();
    expect(after.display_name).toBe("Elliot Cooke");
  });

  it("clears metadata.headline + headline_generated_at on rename", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await db("contacts")
      .where("id", id)
      .update({
        metadata: JSON.stringify({
          headline: "Elliot — old summary",
          headline_generated_at: "2026-04-26T10:00:00.000Z",
          dob: "1980-05-15",
        }),
      });

    await run(program, ["contact", "set", "elliot", "--name", "Elliot Cooke"]);

    const after = await db("contacts").where("id", id).first();
    const meta = JSON.parse(after.metadata);
    expect(meta.headline).toBeUndefined();
    expect(meta.headline_generated_at).toBeUndefined();
    // Other metadata fields are preserved.
    expect(meta.dob).toBe("1980-05-15");
  });

  it("rejects an empty --name", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await run(program, ["contact", "set", "elliot", "--name", "   "]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0; // reset for subsequent tests
    const after = await db("contacts").where("id", id).first();
    expect(after.display_name).toBe("Elliot"); // unchanged
  });

  it("trims surrounding whitespace from --name", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await run(program, ["contact", "set", "elliot", "--name", "  Elliot Cooke  "]);
    const after = await db("contacts").where("id", id).first();
    expect(after.display_name).toBe("Elliot Cooke");
  });

  it("can combine --name with other set flags in one call", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await run(program, [
      "contact",
      "set",
      "elliot",
      "--name",
      "Elliot Cooke",
      "--dob",
      "1980-05-15",
      "--agent",
    ]);

    const after = await db("contacts").where("id", id).first();
    expect(after.display_name).toBe("Elliot Cooke");
    const meta = JSON.parse(after.metadata);
    expect(meta.dob).toBe("1980-05-15");
    expect(meta.is_agent).toBe(true);
    // Headline still cleared by the rename.
    expect(meta.headline).toBeUndefined();
  });

  it("rejects when no flags at all are passed", async () => {
    await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    await run(program, ["contact", "set", "elliot"]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
});

describe("sycamore contact set-id (alias: set-flags)", () => {
  let db: Knex;
  let program: Command;
  let identifierId: string;

  beforeEach(async () => {
    db = await createTestDb();
    program = makeProgram(db);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const contactId = await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    identifierId = await insertContactIdentifier(db, contactId, {
      kind: "whatsapp",
      value: "447712345670@s.whatsapp.net",
      gateway_allowed: 0,
      is_primary: 0,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.destroy();
  });

  it("flips --gateway via the new set-id name", async () => {
    await run(program, ["contact", "set-id", identifierId, "--gateway"]);
    const after = await db("contact_identifiers").where("id", identifierId).first();
    expect(after.gateway_allowed).toBe(1);
  });

  it("flips --gateway via the legacy set-flags name (backwards compat)", async () => {
    await run(program, ["contact", "set-flags", identifierId, "--gateway"]);
    const after = await db("contact_identifiers").where("id", identifierId).first();
    expect(after.gateway_allowed).toBe(1);
  });

  it("clears --gateway via --no-gateway", async () => {
    await db("contact_identifiers").where("id", identifierId).update({ gateway_allowed: 1 });
    await run(program, ["contact", "set-id", identifierId, "--no-gateway"]);
    const after = await db("contact_identifiers").where("id", identifierId).first();
    expect(after.gateway_allowed).toBe(0);
  });

  it("sets --primary and clears any existing primary on the same (contact, kind)", async () => {
    // Add a second whatsapp identifier already flagged primary.
    const contactId = (await db("contact_identifiers").where("id", identifierId).first())
      .contact_id as string;
    const otherId = await insertContactIdentifier(db, contactId, {
      kind: "whatsapp",
      value: "447799999999@s.whatsapp.net",
      is_primary: 1,
    });

    await run(program, ["contact", "set-id", identifierId, "--primary"]);

    const us = await db("contact_identifiers").where("id", identifierId).first();
    const them = await db("contact_identifiers").where("id", otherId).first();
    expect(us.is_primary).toBe(1);
    expect(them.is_primary).toBe(0);
  });

  it("sets --label via the new flag", async () => {
    await run(program, ["contact", "set-id", identifierId, "--label", "personal"]);
    const after = await db("contact_identifiers").where("id", identifierId).first();
    expect(after.label).toBe("personal");
  });

  it('clears the label with --label ""', async () => {
    await db("contact_identifiers").where("id", identifierId).update({ label: "old" });
    await run(program, ["contact", "set-id", identifierId, "--label", ""]);
    const after = await db("contact_identifiers").where("id", identifierId).first();
    expect(after.label).toBeNull();
  });

  it("rejects when no flags are passed", async () => {
    await run(program, ["contact", "set-id", identifierId]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("rejects an unknown identifier UUID", async () => {
    await run(program, ["contact", "set-id", "no-such-id", "--gateway"]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("can combine flags + label in one call", async () => {
    await run(program, [
      "contact",
      "set-id",
      identifierId,
      "--gateway",
      "--primary",
      "--label",
      "work",
    ]);
    const after = await db("contact_identifiers").where("id", identifierId).first();
    expect(after.gateway_allowed).toBe(1);
    expect(after.is_primary).toBe(1);
    expect(after.label).toBe("work");
  });
});
