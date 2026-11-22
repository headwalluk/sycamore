import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { createCatalogReadTool } from "../src/tools/catalog-read/tool.js";
import { catalogReadStats } from "../src/catalog/reads.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolContext } from "../src/tools/types.js";
import { createTestDb } from "./helpers/db.js";

function context(conversationId?: string): ToolContext {
  return {
    env: "test",
    flow: "conversation",
    ...(conversationId && { conversation: { id: conversationId } }),
  } as ToolContext;
}

describe("catalog_read", () => {
  let dir: string;
  let db: Knex;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "catalog-read-test-"));
    db = await createTestDb();
    writeFileSync(
      join(dir, "hosting.md"),
      "---\nsummary: The fleet\n---\n# Hosting\n- Servers run Debian.",
    );
  });
  afterEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    await db.destroy();
  });

  it("returns the entry's body without its frontmatter, and records the read", async () => {
    const tool = createCatalogReadTool({ catalogs: { memory: dir }, db });
    const result = await tool.handler({ catalog: "memory", entry: "hosting" }, context("conv-1"));

    expect(result.success).toBe(true);
    expect(result.content).toBe("# Hosting\n- Servers run Debian.");
    const stats = await catalogReadStats(db, "memory");
    expect(stats).toEqual([
      expect.objectContaining({ entry: "hosting", reads: 1, conversations: 1 }),
    ]);
  });

  it("rejects an unknown catalog without touching the disk", async () => {
    const tool = createCatalogReadTool({ catalogs: { memory: dir }, db });
    const result = await tool.handler({ catalog: "notes", entry: "hosting" }, context());
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("unknown_catalog");
  });

  it("reports a missing or unsafe entry as not found, and records nothing", async () => {
    const tool = createCatalogReadTool({ catalogs: { memory: dir }, db });
    for (const entry of ["nope", "../hosting", "/etc/passwd"]) {
      const result = await tool.handler({ catalog: "memory", entry }, context());
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("entry_not_found");
    }
    expect(await catalogReadStats(db, "memory")).toEqual([]);
  });

  it("offers the configured catalogs as an enum in its schema", () => {
    const tool = createCatalogReadTool({ catalogs: { memory: dir, docs: dir } });
    const schema = tool.toCanonicalSchema().input_schema as {
      properties: { catalog: { enum: string[] } };
    };
    expect(schema.properties.catalog.enum).toEqual(["docs", "memory"]);
  });
});

describe("ToolRegistry.registerAlwaysEnabled", () => {
  it("keeps the tool enabled whatever the operator's list says", () => {
    const registry = new ToolRegistry("test");
    registry.registerAlwaysEnabled(createCatalogReadTool({ catalogs: { memory: "/tmp" } }));

    expect(registry.getEnabled().map((t) => t.name)).toEqual(["catalog_read"]);
    registry.enable([]);
    expect(registry.getEnabled().map((t) => t.name)).toEqual(["catalog_read"]);
    registry.enable(["catalog_read"]); // listing it explicitly is harmless
    expect(registry.getEnabled().map((t) => t.name)).toEqual(["catalog_read"]);
  });
});
