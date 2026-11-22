import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setCatalogEntryFields } from "../src/catalog/edit.js";
import { cleanSummary, summariseEntry, SUMMARY_MAX_CHARS } from "../src/catalog/summarise.js";
import { parseCatalogEntry } from "../src/catalog/catalog.js";
import { clearProviders, registerProvider, ModelProvider } from "../src/providers/base.js";
import type { ProviderCapabilities } from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse, StopReason } from "../src/providers/types.js";
import { createVault } from "../src/vault/index.js";

describe("setCatalogEntryFields", () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "catalog-edit-test-"));
    dir = join(root, "memory", "long-term");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("adds frontmatter to a file that has none, leaving the body alone", () => {
    writeFileSync(join(dir, "hosting.md"), "# Hosting\n- A fact\n");
    expect(setCatalogEntryFields(dir, "hosting", { pinned: "true" })).toBe(true);
    expect(readFileSync(join(dir, "hosting.md"), "utf-8")).toBe(
      "---\npinned: true\n---\n\n# Hosting\n- A fact\n",
    );
  });

  it("keeps existing fields in order, updates one and removes another", () => {
    writeFileSync(
      join(dir, "hosting.md"),
      "---\ntitle: Hosting\nsummary: Old\npinned: true\n---\n\n# Hosting\n",
    );
    setCatalogEntryFields(dir, "hosting", { summary: "New", pinned: null });
    expect(readFileSync(join(dir, "hosting.md"), "utf-8")).toBe(
      "---\ntitle: Hosting\nsummary: New\n---\n\n# Hosting\n",
    );
  });

  it("writes nothing when the change is a no-op", () => {
    const original = "---\npinned: true\n---\n\n# Hosting\n";
    writeFileSync(join(dir, "hosting.md"), original);
    expect(setCatalogEntryFields(dir, "hosting", { pinned: "true" })).toBe(false);
  });

  it("snapshots the previous version into the vault before writing", () => {
    writeFileSync(join(dir, "hosting.md"), "# Hosting\n");
    const vault = createVault(root);
    setCatalogEntryFields(dir, "hosting", { pinned: "true" }, { vault });
    const versions = vault.listVersions(join(dir, "hosting.md"));
    expect(versions).toHaveLength(1);
  });
});

class StubProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  lastRequest: CanonicalRequest | null = null;
  constructor(
    private readonly reply: string,
    private readonly stopReason: StopReason = "end_turn",
  ) {
    super();
  }
  async send(req: CanonicalRequest): Promise<CanonicalResponse> {
    this.lastRequest = req;
    return {
      provider: "anthropic",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text: this.reply }],
      stopReason: this.stopReason,
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

describe("summaries", () => {
  const ENTRY = parseCatalogEntry("vt", "# Larkspur\n- Onboarding pipeline", "vt.md");
  const DEPS = { aliases: { fast: "anthropic/claude-haiku-4-5" }, modelAlias: "fast" };

  beforeEach(() => clearProviders());
  afterEach(() => clearProviders());

  it("cleans a reply to one unquoted line", () => {
    expect(cleanSummary('  "Onboarding pipeline,\n estate-agent sources"  ')).toBe(
      "Onboarding pipeline, estate-agent sources",
    );
  });

  it("cuts an over-long summary at a word boundary", () => {
    const long = "word ".repeat(100);
    const cleaned = cleanSummary(long);
    expect(cleaned.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS + 1);
    expect(cleaned.endsWith("…")).toBe(true);
  });

  it("asks for minimal thinking and returns the cleaned summary", async () => {
    const stub = new StubProvider("Onboarding pipeline, CSV import, agent roles");
    registerProvider(stub);
    expect(await summariseEntry(ENTRY, DEPS)).toBe("Onboarding pipeline, CSV import, agent roles");
    expect(stub.lastRequest?.thinking).toBe("minimal");
  });

  it("refuses a cut-off or empty summary", async () => {
    registerProvider(new StubProvider("Onboarding pipeline, CSV", "max_tokens"));
    await expect(summariseEntry(ENTRY, DEPS)).rejects.toThrow(/cut off/);
    clearProviders();
    registerProvider(new StubProvider("   "));
    await expect(summariseEntry(ENTRY, DEPS)).rejects.toThrow(/empty summary/);
  });
});
