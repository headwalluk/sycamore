/**
 * Tests for `contact_note_add` — the append-only bio mutation tool.
 *
 * The tool's contract has three load-bearing pieces:
 *   1. Operator-authored sections of the bio are preserved verbatim.
 *   2. Agent observations land under a single `## Agent observations`
 *      section, even across many calls; they don't sprawl as separate
 *      sections per invocation.
 *   3. After writing, `metadata.headline` is NULL'd so the next
 *      roster build JIT-regenerates the one-liner.
 *
 * Plus a privacy assertion: identifier values must never appear in
 * the tool's input or output schema, mirroring the read tools.
 *
 * The append logic itself (`appendAgentObservation`) is also exercised
 * directly because it has enough edge cases (empty file, section
 * absent, section present, section followed by another section, …)
 * to deserve unit tests in addition to the end-to-end coverage.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { createTestDb, insertContact } from "./helpers/db.js";
import {
  appendAgentObservation,
  createContactNoteAddTool,
} from "../src/tools/contact-note-add/tool.js";
import type { ToolContext } from "../src/tools/types.js";

const TEST_CONTEXT: ToolContext = { env: "test", flow: "conversation" };

describe("appendAgentObservation", () => {
  it("creates the section when the bio is empty", () => {
    const result = appendAgentObservation("", "- 2026-04-27: Met at the conference.");
    expect(result).toBe("## Agent observations\n\n- 2026-04-27: Met at the conference.\n");
  });

  it("appends a heading + entry to a bio that doesn't yet have the section", () => {
    const result = appendAgentObservation(
      "## Operator notes\n\nKnown since 2018. Lives in Bristol.",
      "- 2026-04-27: Mentioned cycling.",
    );
    expect(result).toBe(
      "## Operator notes\n\nKnown since 2018. Lives in Bristol.\n\n## Agent observations\n\n- 2026-04-27: Mentioned cycling.\n",
    );
  });

  it("appends to an existing section without creating a new heading", () => {
    const before =
      "## Operator notes\n\nKnown since 2018.\n\n## Agent observations\n\n- 2026-04-25: Earlier note.\n";
    const result = appendAgentObservation(before, "- 2026-04-27: Newer note.");
    expect(result).toBe(
      "## Operator notes\n\nKnown since 2018.\n\n## Agent observations\n\n- 2026-04-25: Earlier note.\n- 2026-04-27: Newer note.\n",
    );
  });

  it("inserts the entry at the end of the section when other sections follow", () => {
    const before =
      "## Operator notes\n\nNotes.\n\n## Agent observations\n\n- 2026-04-25: First.\n\n## Other section\n\nMore stuff.\n";
    const result = appendAgentObservation(before, "- 2026-04-27: Second.");
    expect(result).toContain("- 2026-04-25: First.\n- 2026-04-27: Second.\n\n## Other section");
  });

  it("preserves operator-authored content above and below the section", () => {
    const before =
      "Free-text intro.\n\n## Operator notes\n\nLine 1.\n\n## Agent observations\n\n- 2026-04-25: Old.\n\n## Closing\n\nFooter line.\n";
    const result = appendAgentObservation(before, "- 2026-04-27: New.");
    expect(result).toContain("Free-text intro.");
    expect(result).toContain("## Operator notes\n\nLine 1.");
    expect(result).toContain("- 2026-04-25: Old.\n- 2026-04-27: New.");
    expect(result).toContain("## Closing\n\nFooter line.");
  });

  it("does not accumulate trailing blank lines across many appends", () => {
    let bio = "";
    for (let i = 0; i < 5; i += 1) {
      bio = appendAgentObservation(bio, `- 2026-04-2${i}: note ${i}.`);
    }
    // No double blank lines inside the section after iterative appends.
    expect(bio).not.toContain("\n\n\n");
  });
});

describe("contact_note_add tool", () => {
  let db: Knex;
  let tmp: string;
  let addressBookDir: string;

  beforeEach(async () => {
    db = await createTestDb();
    tmp = mkdtempSync(join(tmpdir(), "sycamore-note-add-"));
    addressBookDir = join(tmp, "address-book");
    mkdirSync(addressBookDir, { recursive: true });
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(tmp, { recursive: true, force: true });
  });

  function makeTool() {
    return createContactNoteAddTool({
      db,
      addressBookDir,
      aliases: { fast: "anthropic/claude-haiku-4-5" },
      regenModelAlias: "fast",
    });
  }

  it("appends a note to an existing bio file under the agent-observations section", async () => {
    const id = await insertContact(db, {
      slug: "elliot",
      display_name: "Elliot",
      bio_path: "elliot.md",
    });
    writeFileSync(join(addressBookDir, "elliot.md"), "## Operator notes\n\nMet at conference.\n");

    const tool = makeTool();
    const result = await tool.handler(
      { slug: "elliot", note: "Mentioned a 100km ride this weekend." },
      TEST_CONTEXT,
    );

    expect(result.success).toBe(true);
    expect(result.content.appended).toBe(true);
    const after = readFileSync(join(addressBookDir, "elliot.md"), "utf-8");
    expect(after).toContain("## Operator notes");
    expect(after).toContain("Met at conference.");
    expect(after).toContain("## Agent observations");
    expect(after).toMatch(/- \d{4}-\d{2}-\d{2}: Mentioned a 100km ride this weekend\./);

    // bio_path was already set; should remain unchanged.
    const row = await db("contacts").where("id", id).first();
    expect(row.bio_path).toBe("elliot.md");
  });

  it("dates a note with the local date, not the UTC one (M58)", async () => {
    // 23:30 UTC on 1 July is 00:30 BST on 2 July: the note belongs to the 2nd.
    const originalTz = process.env.TZ;
    process.env.TZ = "Europe/London";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-01T23:30:00.000Z"));
    try {
      await insertContact(db, { slug: "elliot", display_name: "Elliot", bio_path: "elliot.md" });
      const tool = makeTool();
      const result = await tool.handler({ slug: "elliot", note: "Late night note." }, TEST_CONTEXT);

      expect(result.success).toBe(true);
      const after = readFileSync(join(addressBookDir, "elliot.md"), "utf-8");
      expect(after).toContain("- 2026-07-02: Late night note.");
    } finally {
      vi.useRealTimers();
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it("creates the bio file and sets bio_path when the contact had none", async () => {
    const id = await insertContact(db, { slug: "elliot", display_name: "Elliot" });

    const tool = makeTool();
    const result = await tool.handler({ slug: "elliot", note: "First observation." }, TEST_CONTEXT);

    expect(result.success).toBe(true);
    expect(existsSync(join(addressBookDir, "elliot.md"))).toBe(true);

    const row = await db("contacts").where("id", id).first();
    expect(row.bio_path).toBe("elliot.md");
  });

  it("NULLs metadata.headline + headline_generated_at after writing", async () => {
    const id = await insertContact(db, {
      slug: "elliot",
      display_name: "Elliot",
      bio_path: "elliot.md",
    });
    await db("contacts")
      .where("id", id)
      .update({
        metadata: JSON.stringify({
          headline: "Old headline",
          headline_generated_at: "2026-04-26T10:00:00.000Z",
          dob: "1980-05-15",
        }),
      });
    writeFileSync(join(addressBookDir, "elliot.md"), "Old bio.");

    const tool = makeTool();
    await tool.handler({ slug: "elliot", note: "New thing." }, TEST_CONTEXT);

    const row = await db("contacts").where("id", id).first();
    const meta = JSON.parse(row.metadata);
    expect(meta.headline).toBeUndefined();
    expect(meta.headline_generated_at).toBeUndefined();
    // Other metadata fields are preserved.
    expect(meta.dob).toBe("1980-05-15");
  });

  it("rejects an empty note", async () => {
    await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    const tool = makeTool();
    const result = await tool.handler({ slug: "elliot", note: "   " }, TEST_CONTEXT);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("missing_note");
  });

  it("rejects a multi-line note (force separate calls)", async () => {
    await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    const tool = makeTool();
    const result = await tool.handler(
      { slug: "elliot", note: "Line one.\nLine two." },
      TEST_CONTEXT,
    );
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("note_multiline");
  });

  it("rejects an over-length note", async () => {
    await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    const tool = makeTool();
    const longNote = "x".repeat(501);
    const result = await tool.handler({ slug: "elliot", note: longNote }, TEST_CONTEXT);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("note_too_long");
  });

  it("returns not_found for an unknown slug", async () => {
    const tool = makeTool();
    const result = await tool.handler({ slug: "ghost", note: "Anything." }, TEST_CONTEXT);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("not_found");
  });

  it("never includes identifier values in the response (privacy contract)", async () => {
    await insertContact(db, { slug: "elliot", display_name: "Elliot" });
    const tool = makeTool();
    const result = await tool.handler({ slug: "elliot", note: "Some observation." }, TEST_CONTEXT);

    // The tool's output schema only carries slug + bio_path + appended;
    // sanity-check that no input identifier-like string ever leaks back.
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain("@");
    expect(serialised).not.toMatch(/\d{10,}/);
  });

  it("preserves operator-set bio sections even after multiple appends", async () => {
    await insertContact(db, {
      slug: "elliot",
      display_name: "Elliot",
      bio_path: "elliot.md",
    });
    writeFileSync(
      join(addressBookDir, "elliot.md"),
      "## About\n\nLong-time business partner. Cycling enthusiast.\n",
    );

    const tool = makeTool();
    await tool.handler({ slug: "elliot", note: "First." }, TEST_CONTEXT);
    await tool.handler({ slug: "elliot", note: "Second." }, TEST_CONTEXT);
    await tool.handler({ slug: "elliot", note: "Third." }, TEST_CONTEXT);

    const after = readFileSync(join(addressBookDir, "elliot.md"), "utf-8");
    expect(after).toContain("## About");
    expect(after).toContain("Long-time business partner. Cycling enthusiast.");
    expect(after).toContain("- ");
    // Should be exactly one Agent observations heading.
    const matches = after.match(/^## Agent observations$/gm);
    expect(matches).not.toBeNull();
    expect(matches!).toHaveLength(1);
    // All three notes should be present.
    expect(after).toContain("First.");
    expect(after).toContain("Second.");
    expect(after).toContain("Third.");
  });
});
