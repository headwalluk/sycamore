import { describe, it, expect } from "vitest";
import {
  formatContext,
  formatBool,
  formatTags,
  renderListTable,
  filterListEntries,
} from "../src/cli/commands/model.js";
import type { ModelCatalogueEntry } from "../src/providers/catalogue.js";

// ── formatContext ─────────────────────────────────────────────────

describe("formatContext", () => {
  it("renders thousands as <n>k", () => {
    expect(formatContext(8000)).toBe("8k");
    expect(formatContext(32_768)).toBe("33k");
    expect(formatContext(128_000)).toBe("128k");
    expect(formatContext(200_000)).toBe("200k");
  });

  it("rounds to the nearest thousand", () => {
    expect(formatContext(1500)).toBe("2k");
    expect(formatContext(1499)).toBe("1k");
  });

  it("keeps going past 1M (matches openclaw's '1016k' style)", () => {
    expect(formatContext(1_000_000)).toBe("1000k");
    expect(formatContext(1_016_000)).toBe("1016k");
  });

  it("renders undefined as '-'", () => {
    expect(formatContext(undefined)).toBe("-");
  });
});

// ── formatBool ────────────────────────────────────────────────────

describe("formatBool", () => {
  it("maps booleans to yes/no", () => {
    expect(formatBool(true)).toBe("yes");
    expect(formatBool(false)).toBe("no");
  });
});

// ── formatTags ────────────────────────────────────────────────────

describe("formatTags", () => {
  it("joins tags with comma, no space (openclaw style)", () => {
    expect(formatTags(["default", "configured", "alias:chat"])).toBe(
      "default,configured,alias:chat",
    );
  });

  it("renders empty list as empty string", () => {
    expect(formatTags([])).toBe("");
  });
});

// ── renderListTable ───────────────────────────────────────────────

describe("renderListTable", () => {
  const entries: ModelCatalogueEntry[] = [
    {
      id: "anthropic/claude-sonnet-4-6",
      modalities: "text+image",
      contextTokens: 200_000,
      local: false,
      auth: true,
      tags: ["default", "configured", "alias:chat"],
    },
    {
      id: "cortex/llama3.2:3b",
      modalities: "text",
      contextTokens: 128_000,
      local: true,
      auth: true,
      tags: ["configured", "alias:local-chat"],
    },
  ];

  it("renders a header row with uppercased column names", () => {
    const out = renderListTable(entries);
    const [header] = out.split("\n");
    expect(header).toContain("MODEL");
    expect(header).toContain("INPUT");
    expect(header).toContain("CTX");
    expect(header).toContain("LOCAL");
    expect(header).toContain("AUTH");
    expect(header).toContain("TAGS");
  });

  it("includes each entry's id, ctx, local flag, and tags", () => {
    const out = renderListTable(entries);
    expect(out).toContain("anthropic/claude-sonnet-4-6");
    expect(out).toContain("200k");
    expect(out).toContain("yes");
    expect(out).toContain("default,configured,alias:chat");

    expect(out).toContain("cortex/llama3.2:3b");
    expect(out).toContain("128k");
  });

  it("renders unknown ctx + modalities as '-'", () => {
    const out = renderListTable([
      {
        id: "mystery/model",
        local: false,
        auth: true,
        tags: [],
      },
    ]);
    // Two hyphens (one for ctx, one for input), not one.
    expect(out.match(/-/g)!.length).toBeGreaterThanOrEqual(2);
  });
});

// ── filterListEntries ─────────────────────────────────────────────

describe("filterListEntries", () => {
  const entries: ModelCatalogueEntry[] = [
    {
      id: "anthropic/claude-sonnet-4-6",
      local: false,
      auth: true,
      tags: ["default", "configured", "alias:chat"],
    },
    {
      id: "anthropic/claude-opus-4-6",
      local: false,
      auth: true,
      tags: [],
    },
    {
      id: "cortex/llama3.2:3b",
      local: true,
      auth: true,
      tags: ["configured", "alias:local-chat"],
    },
    {
      id: "cortex/qwen2:1.5b",
      local: true,
      auth: true,
      tags: [],
    },
  ];

  it("default (no --all) keeps only tagged entries", () => {
    const result = filterListEntries(entries, {});
    expect(result.map((e) => e.id).sort()).toEqual([
      "anthropic/claude-sonnet-4-6",
      "cortex/llama3.2:3b",
    ]);
  });

  it("--all keeps every entry", () => {
    const result = filterListEntries(entries, { all: true });
    expect(result).toHaveLength(4);
  });

  it("--provider filters by provider prefix", () => {
    const result = filterListEntries(entries, { all: true, provider: "cortex" });
    expect(result.map((e) => e.id)).toEqual(["cortex/llama3.2:3b", "cortex/qwen2:1.5b"]);
  });

  it("--provider composes with the default tag filter", () => {
    const result = filterListEntries(entries, { provider: "cortex" });
    expect(result.map((e) => e.id)).toEqual(["cortex/llama3.2:3b"]);
  });

  it("returns an empty array when the provider filter matches nothing", () => {
    const result = filterListEntries(entries, { all: true, provider: "mystery" });
    expect(result).toEqual([]);
  });
});
