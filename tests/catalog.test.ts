import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { parseFrontmatter, renderFrontmatter } from "../src/catalog/frontmatter.js";
import {
  CatalogEntryError,
  listCatalogEntries,
  parseCatalogEntry,
  readCatalogEntry,
  renderIndexLine,
  resolveCatalogEntryPath,
} from "../src/catalog/catalog.js";
import { catalogReadStats, recordCatalogRead } from "../src/catalog/reads.js";
import { createTestDb } from "./helpers/db.js";

describe("frontmatter", () => {
  it("parses flat key: value lines, keeping colons inside values", () => {
    const raw = "---\ntitle: Larkspur\nsummary: Sam's business: stack and agents\n---\n# Body";
    const parsed = parseFrontmatter(raw, "x.md");
    expect(parsed.fields).toEqual({
      title: "Larkspur",
      summary: "Sam's business: stack and agents",
    });
    expect(parsed.body).toBe("# Body");
  });

  it("treats a file without a leading fence as all body", () => {
    expect(parseFrontmatter("# Just a heading\n- fact", "x.md")).toEqual({
      fields: {},
      body: "# Just a heading\n- fact",
    });
  });

  it("treats an unclosed fence as body-only rather than eating content", () => {
    const parsed = parseFrontmatter("---\ntitle: Broken\n# Body", "x.md");
    expect(parsed.fields).toEqual({});
    expect(parsed.body).toContain("# Body");
  });

  it("round-trips through render and parse, flattening multi-line values", () => {
    const rendered = renderFrontmatter(
      { title: "Topic", summary: "line one\nline two", pinned: "true" },
      "# Topic\n- a fact",
    );
    const parsed = parseFrontmatter(rendered, "x.md");
    expect(parsed.fields).toEqual({ title: "Topic", summary: "line one line two", pinned: "true" });
    expect(parsed.body).toBe("# Topic\n- a fact");
  });
});

describe("catalog entries", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "catalog-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("takes the title from frontmatter, then the H1, then the slug", () => {
    expect(parseCatalogEntry("a", "---\ntitle: From FM\n---\n# From H1", "a.md").title).toBe(
      "From FM",
    );
    expect(parseCatalogEntry("b", "# From H1\n- fact", "b.md").title).toBe("From H1");
    expect(parseCatalogEntry("c", "- no heading at all", "c.md").title).toBe("c");
  });

  it("reads pinned as a boolean and sizes the body without its frontmatter", () => {
    const entry = parseCatalogEntry("t", "---\npinned: yes\n---\n12345678", "t.md");
    expect(entry.pinned).toBe(true);
    expect(entry.tokens).toBe(2); // 8 chars of body only
  });

  it("lists only .md files, sorted, honouring the include filter", () => {
    writeFileSync(join(dir, "b-topic.md"), "# B");
    writeFileSync(join(dir, "a-topic.md"), "# A");
    writeFileSync(join(dir, "notes.txt"), "not markdown");
    writeFileSync(join(dir, "2026-09-01T02-00-00-000Z-dream.md"), "### Daily");
    mkdirSync(join(dir, "sub.md"));

    expect(listCatalogEntries(dir).map((e) => e.slug)).toEqual([
      "2026-09-01T02-00-00-000Z-dream",
      "a-topic",
      "b-topic",
    ]);
    const topicsOnly = listCatalogEntries(dir, (name) => !name.endsWith("-dream.md"));
    expect(topicsOnly.map((e) => e.slug)).toEqual(["a-topic", "b-topic"]);
  });

  it("treats a missing directory as an empty catalog", () => {
    expect(listCatalogEntries(join(dir, "nope"))).toEqual([]);
  });

  it("reads an entry by slug, with or without the .md extension", () => {
    writeFileSync(join(dir, "hosting.md"), "---\nsummary: Fleet\n---\n# Hosting\n- a fact");
    expect(readCatalogEntry(dir, "hosting").body).toBe("# Hosting\n- a fact");
    expect(readCatalogEntry(dir, "hosting.md").summary).toBe("Fleet");
  });

  it("refuses path traversal, separators and absolute paths", () => {
    writeFileSync(join(dir, "ok.md"), "# OK");
    for (const bad of ["../ok", "..", "sub/ok", "/etc/passwd", "ok/../ok", ".hidden", ""]) {
      expect(() => resolveCatalogEntryPath(dir, bad)).toThrow(CatalogEntryError);
    }
  });

  it("refuses a symlink that points outside the catalog", () => {
    const outside = mkdtempSync(join(tmpdir(), "catalog-outside-"));
    writeFileSync(join(outside, "secret.md"), "# Secret");
    symlinkSync(join(outside, "secret.md"), join(dir, "sneaky.md"));
    try {
      expect(() => readCatalogEntry(dir, "sneaky")).toThrow(/isn't an entry in this catalog/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reports an unknown slug as a missing entry", () => {
    expect(() => readCatalogEntry(dir, "nothing-here")).toThrow(/no entry "nothing-here"/);
  });

  it("renders an index line with summary and size, or the title alone", () => {
    const withSummary = parseCatalogEntry("vt", "---\nsummary: Sam's business\n---\n# VT", "vt.md");
    expect(renderIndexLine(withSummary)).toBe("- `vt` | VT: Sam's business | ≈1 tokens");
    const big = parseCatalogEntry("big", "# Big\n" + "x".repeat(13_000), "big.md");
    expect(renderIndexLine(big)).toBe("- `big` | Big | ≈3.3k tokens");
  });
});

describe("catalog reads", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await db.destroy();
  });

  it("counts reads and distinct conversations per entry, most-read first", async () => {
    await recordCatalogRead(db, { catalog: "memory", entry: "hosting", conversationId: "c1" });
    await recordCatalogRead(db, { catalog: "memory", entry: "hosting", conversationId: "c1" });
    await recordCatalogRead(db, { catalog: "memory", entry: "hosting", conversationId: "c2" });
    await recordCatalogRead(db, { catalog: "memory", entry: "seo", conversationId: null });
    await recordCatalogRead(db, { catalog: "notes", entry: "hosting", conversationId: "c3" });

    const stats = await catalogReadStats(db, "memory");
    expect(stats.map((s) => [s.entry, s.reads, s.conversations])).toEqual([
      ["hosting", 3, 2],
      ["seo", 1, 0],
    ]);
  });

  it("limits the window with sinceIso", async () => {
    await recordCatalogRead(db, {
      catalog: "memory",
      entry: "old",
      conversationId: "c1",
      readAt: "2026-01-01T00:00:00.000Z",
    });
    await recordCatalogRead(db, {
      catalog: "memory",
      entry: "new",
      conversationId: "c1",
      readAt: "2026-09-01T00:00:00.000Z",
    });
    const stats = await catalogReadStats(db, "memory", "2026-06-01T00:00:00.000Z");
    expect(stats.map((s) => s.entry)).toEqual(["new"]);
  });

  it("keeps a read row whose conversation no longer exists (no foreign key)", async () => {
    await recordCatalogRead(db, {
      catalog: "memory",
      entry: "hosting",
      conversationId: "a-pruned-conversation",
    });
    expect((await catalogReadStats(db, "memory"))[0].conversations).toBe(1);
  });
});
