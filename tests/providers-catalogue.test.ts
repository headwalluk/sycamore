import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelCatalogue } from "../src/providers/catalogue.js";
import { log } from "../src/lib/log.js";
import { ModelProvider, type ProviderCapabilities, type ModelInfo } from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import type { AliasMap } from "../src/providers/aliases.js";

// ── Test fakes ────────────────────────────────────────────────────

class FakeProvider extends ModelProvider {
  readonly name: string;
  override readonly isLocal: boolean;
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };

  private readonly models: ModelInfo[];
  public listCalls = 0;
  public listModelsThrows = false;

  constructor(opts: { name: string; isLocal?: boolean; models: ModelInfo[] }) {
    super();
    this.name = opts.name;
    this.isLocal = opts.isLocal ?? false;
    this.models = opts.models;
  }

  async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
    throw new Error("not used in catalogue tests");
  }

  override async listModels(): Promise<ModelInfo[]> {
    this.listCalls += 1;
    if (this.listModelsThrows) throw new Error(`${this.name} listModels boom`);
    return this.models;
  }
}

// ── Tests ─────────────────────────────────────────────────────────

describe("ModelCatalogue", () => {
  let cacheDir: string;
  let cachePath: string;

  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "sycamore-catalogue-"));
    cachePath = join(cacheDir, "data", "model-cache.json");
  });

  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  // ── Enumeration + enrichment ────────────────────────────────────

  it("aggregates models from every registered provider", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-sonnet-4-5" }, { id: "anthropic/claude-haiku-4-5" }],
    });
    const cortex = new FakeProvider({
      name: "cortex",
      isLocal: true,
      models: [{ id: "cortex/llama3.2:3b" }],
    });

    const catalogue = new ModelCatalogue({ providers: [anthropic, cortex] });
    const list = await catalogue.list();

    expect(list.map((m) => m.id)).toEqual([
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-sonnet-4-5",
      "cortex/llama3.2:3b",
    ]);
  });

  it("sets the `local` flag from the provider class", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const cortex = new FakeProvider({
      name: "cortex",
      isLocal: true,
      models: [{ id: "cortex/llama3.2:3b" }],
    });

    const catalogue = new ModelCatalogue({ providers: [anthropic, cortex] });
    const list = await catalogue.list();

    expect(list.find((m) => m.id === "anthropic/claude-haiku-4-5")!.local).toBe(false);
    expect(list.find((m) => m.id === "cortex/llama3.2:3b")!.local).toBe(true);
  });

  it("sets the `auth` flag from hasAuth()", async () => {
    const provider = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const catalogue = new ModelCatalogue({ providers: [provider] });
    const [entry] = await catalogue.list();
    expect(entry!.auth).toBe(true);
  });

  it("fills context window + modalities from the defaults table when the provider omits them", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-opus-4-6" }],
    });

    const catalogue = new ModelCatalogue({ providers: [anthropic] });
    const [entry] = await catalogue.list();

    expect(entry!.contextTokens).toBe(200_000);
    expect(entry!.modalities).toBe("text+image");
  });

  it("prefers provider-reported values over defaults", async () => {
    const openrouter = new FakeProvider({
      name: "openrouter",
      models: [
        {
          id: "openrouter/google/gemini-2.5-flash",
          contextTokens: 500_000,
          modalities: "text",
        },
      ],
    });

    const catalogue = new ModelCatalogue({ providers: [openrouter] });
    const [entry] = await catalogue.list();

    expect(entry!.contextTokens).toBe(500_000);
    expect(entry!.modalities).toBe("text");
  });

  it("prefers operator overrides over provider-reported values and defaults", async () => {
    const cortex = new FakeProvider({
      name: "cortex",
      isLocal: true,
      models: [{ id: "cortex/qwen2:1.5b", contextTokens: 4096 }],
    });

    const catalogue = new ModelCatalogue({
      providers: [cortex],
      operatorOverrides: {
        "cortex/qwen2:1.5b": { contextTokens: 8192, modalities: "text" },
      },
    });
    const [entry] = await catalogue.list();

    expect(entry!.contextTokens).toBe(8192);
    expect(entry!.modalities).toBe("text");
  });

  // ── Tags ────────────────────────────────────────────────────────

  it("tags the default target as `default`, `configured`, and each alias:X pointing at it", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-sonnet-4-6" }],
    });
    const aliases: AliasMap = {
      default: "chat",
      chat: "anthropic/claude-sonnet-4-6",
      research: "anthropic/claude-sonnet-4-6",
    };

    const catalogue = new ModelCatalogue({ providers: [anthropic], aliasMap: aliases });
    const [entry] = await catalogue.list();

    expect(entry!.tags).toContain("default");
    expect(entry!.tags).toContain("configured");
    expect(entry!.tags).toContain("alias:chat");
    expect(entry!.tags).toContain("alias:research");
    // "default" is a tag on its own; we don't also emit "alias:default".
    expect(entry!.tags).not.toContain("alias:default");
  });

  it("gives models no tags when they aren't referenced by any alias", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }, { id: "anthropic/claude-opus-4-6" }],
    });
    const aliases: AliasMap = {
      default: "chat",
      chat: "anthropic/claude-haiku-4-5",
    };

    const catalogue = new ModelCatalogue({ providers: [anthropic], aliasMap: aliases });
    const list = await catalogue.list();
    const opus = list.find((m) => m.id === "anthropic/claude-opus-4-6")!;

    expect(opus.tags).toEqual([]);
  });

  it("skips aliases that fail to resolve (silent, not a crash)", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const aliases: AliasMap = {
      default: "chat",
      chat: "anthropic/claude-haiku-4-5",
      broken: "this-alias-does-not-exist",
    };

    const catalogue = new ModelCatalogue({ providers: [anthropic], aliasMap: aliases });
    const list = await catalogue.list();
    expect(list).toHaveLength(1);
    expect(list[0]!.tags).toContain("default");
  });

  // ── Laziness + caching ───────────────────────────────────────────

  it("builds lazily — no provider calls before the first list()", () => {
    const provider = new FakeProvider({ name: "anthropic", models: [] });
    new ModelCatalogue({ providers: [provider] });
    expect(provider.listCalls).toBe(0);
  });

  it("caches the built map — subsequent list() calls do not re-hit the provider", async () => {
    const provider = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const catalogue = new ModelCatalogue({ providers: [provider] });

    await catalogue.list();
    await catalogue.list();
    await catalogue.list();

    expect(provider.listCalls).toBe(1);
  });

  it("refresh:true re-fetches from providers", async () => {
    const provider = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const catalogue = new ModelCatalogue({ providers: [provider] });

    await catalogue.list();
    await catalogue.list({ refresh: true });

    expect(provider.listCalls).toBe(2);
  });

  it("concurrent list() calls share a single in-flight build", async () => {
    const provider = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const catalogue = new ModelCatalogue({ providers: [provider] });

    await Promise.all([catalogue.list(), catalogue.list(), catalogue.list()]);
    expect(provider.listCalls).toBe(1);
  });

  // ── Disk cache ───────────────────────────────────────────────────

  it("writes the disk cache for remote providers after a fresh fetch", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const catalogue = new ModelCatalogue({ providers: [anthropic], cachePath });

    await catalogue.list();

    expect(existsSync(cachePath)).toBe(true);
    const raw = readFileSync(cachePath, "utf-8");
    const parsed = JSON.parse(raw) as { version: number; entries: Record<string, unknown> };
    expect(parsed.version).toBe(1);
    expect(parsed.entries.anthropic).toBeDefined();
  });

  it("reads from the disk cache within TTL instead of calling the provider", async () => {
    const cache = {
      version: 1,
      entries: {
        anthropic: {
          fetched_at: new Date().toISOString(),
          models: [{ id: "anthropic/cached-entry" }],
        },
      },
    };
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(cacheDir, "data"), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cache), { mode: 0o600 });

    const provider = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/live-entry" }],
    });
    const catalogue = new ModelCatalogue({ providers: [provider], cachePath });

    const list = await catalogue.list();
    expect(provider.listCalls).toBe(0);
    expect(list.map((m) => m.id)).toEqual(["anthropic/cached-entry"]);
  });

  it("ignores a cache entry past TTL and re-fetches", async () => {
    const oldTimestamp = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const cache = {
      version: 1,
      entries: {
        anthropic: {
          fetched_at: oldTimestamp,
          models: [{ id: "anthropic/stale-entry" }],
        },
      },
    };
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(cacheDir, "data"), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cache), { mode: 0o600 });

    const provider = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/live-entry" }],
    });
    const catalogue = new ModelCatalogue({ providers: [provider], cachePath });

    const list = await catalogue.list();
    expect(provider.listCalls).toBe(1);
    expect(list.map((m) => m.id)).toEqual(["anthropic/live-entry"]);
  });

  it("never caches local-provider responses — always calls listModels", async () => {
    const cortex = new FakeProvider({
      name: "cortex",
      isLocal: true,
      models: [{ id: "cortex/llama3.2:3b" }],
    });
    const catalogue = new ModelCatalogue({ providers: [cortex], cachePath });

    await catalogue.list();
    expect(cortex.listCalls).toBe(1);
    expect(existsSync(cachePath)).toBe(false);

    // Rebuild from scratch — local provider should fetch again.
    const catalogue2 = new ModelCatalogue({ providers: [cortex], cachePath });
    await catalogue2.list();
    expect(cortex.listCalls).toBe(2);
  });

  it("warns-and-refetches when the cache file is corrupt", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(cacheDir, "data"), { recursive: true });
    writeFileSync(cachePath, "this is not json", { mode: 0o600 });

    const provider = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/live-entry" }],
    });
    const catalogue = new ModelCatalogue({ providers: [provider], cachePath });

    const list = await catalogue.list();
    expect(provider.listCalls).toBe(1);
    expect(list).toHaveLength(1);
  });

  it("ignores a cache file with the wrong version", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(cacheDir, "data"), { recursive: true });
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 999,
        entries: { anthropic: { fetched_at: new Date().toISOString(), models: [] } },
      }),
      { mode: 0o600 },
    );

    const provider = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/live-entry" }],
    });
    const catalogue = new ModelCatalogue({ providers: [provider], cachePath });

    const list = await catalogue.list();
    expect(provider.listCalls).toBe(1);
    expect(list[0]!.id).toBe("anthropic/live-entry");
  });

  // ── Fault tolerance ─────────────────────────────────────────────

  it("continues building when one provider's listModels throws", async () => {
    const working = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const flaky = new FakeProvider({
      name: "openrouter",
      models: [],
    });
    flaky.listModelsThrows = true;

    const catalogue = new ModelCatalogue({ providers: [working, flaky] });
    const list = await catalogue.list();

    expect(list.map((m) => m.id)).toEqual(["anthropic/claude-haiku-4-5"]);
  });

  // ── get() ───────────────────────────────────────────────────────

  it("get() returns a single entry by id", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const catalogue = new ModelCatalogue({ providers: [anthropic] });

    const entry = await catalogue.get("anthropic/claude-haiku-4-5");
    expect(entry).toBeDefined();
    expect(entry!.id).toBe("anthropic/claude-haiku-4-5");
  });

  it("get() returns undefined for an unknown id", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const catalogue = new ModelCatalogue({ providers: [anthropic] });

    expect(await catalogue.get("made-up/model")).toBeUndefined();
  });

  // ── modalitiesFor() fallback ────────────────────────────────────

  it("modalitiesFor() returns the catalogue entry's modalities when the model is listed", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5", modalities: "text" }],
    });
    const catalogue = new ModelCatalogue({ providers: [anthropic] });

    expect(await catalogue.modalitiesFor("anthropic/claude-haiku-4-5")).toBe("text");
  });

  it("modalitiesFor() falls back to the family defaults when the provider's model list failed", async () => {
    const anthropic = new FakeProvider({ name: "anthropic", models: [] });
    anthropic.listModelsThrows = true;
    const catalogue = new ModelCatalogue({ providers: [anthropic] });

    expect(await catalogue.get("anthropic/claude-haiku-5-5")).toBeUndefined();
    expect(await catalogue.modalitiesFor("anthropic/claude-haiku-5-5")).toBe("text+image");
  });

  it("modalitiesFor() prefers an operator override over the defaults for a missing model", async () => {
    const anthropic = new FakeProvider({ name: "anthropic", models: [] });
    anthropic.listModelsThrows = true;
    const catalogue = new ModelCatalogue({
      providers: [anthropic],
      operatorOverrides: { "anthropic/claude-haiku-5-5": { modalities: "text" } },
    });

    expect(await catalogue.modalitiesFor("anthropic/claude-haiku-5-5")).toBe("text");
  });

  it("modalitiesFor() returns undefined for a missing model nothing knows about", async () => {
    const cortex = new FakeProvider({ name: "cortex", models: [] });
    const catalogue = new ModelCatalogue({ providers: [cortex] });

    expect(await catalogue.modalitiesFor("cortex/mystery:1b")).toBeUndefined();
  });

  it("modalitiesFor() warns once per missing model, not on every lookup", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const anthropic = new FakeProvider({ name: "anthropic", models: [] });
    anthropic.listModelsThrows = true;
    const catalogue = new ModelCatalogue({ providers: [anthropic] });

    await catalogue.modalitiesFor("anthropic/claude-haiku-5-5");
    await catalogue.modalitiesFor("anthropic/claude-haiku-5-5");
    await catalogue.modalitiesFor("anthropic/claude-haiku-5-5");

    const missingWarnings = warn.mock.calls.filter(([message]) =>
      String(message).includes("model not in the catalogue"),
    );
    expect(missingWarnings).toHaveLength(1);
    warn.mockRestore();
  });

  // ── Retrying a build with a failed provider ─────────────────────

  it("retries a provider whose model list failed once the retry interval has passed", async () => {
    let clock = 1_000_000;
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-5-5", modalities: "text+image" }],
    });
    anthropic.listModelsThrows = true;
    const catalogue = new ModelCatalogue({
      providers: [anthropic],
      now: () => clock,
      failedBuildRetryMs: 60_000,
    });

    expect(await catalogue.get("anthropic/claude-haiku-5-5")).toBeUndefined();
    expect(anthropic.listCalls).toBe(1);

    anthropic.listModelsThrows = false;
    clock += 30_000;
    expect(await catalogue.get("anthropic/claude-haiku-5-5")).toBeUndefined();
    expect(anthropic.listCalls).toBe(1);

    clock += 30_000;
    expect(await catalogue.get("anthropic/claude-haiku-5-5")).toBeDefined();
    expect(anthropic.listCalls).toBe(2);
    expect(await catalogue.getProviderStatus("anthropic")).toBe("fetched");
  });

  it("keeps retrying on the interval while the provider is still failing", async () => {
    let clock = 1_000_000;
    const anthropic = new FakeProvider({ name: "anthropic", models: [] });
    anthropic.listModelsThrows = true;
    const catalogue = new ModelCatalogue({
      providers: [anthropic],
      now: () => clock,
      failedBuildRetryMs: 60_000,
    });

    await catalogue.list();
    clock += 60_000;
    await catalogue.list();
    clock += 60_000;
    await catalogue.list();

    expect(anthropic.listCalls).toBe(3);
  });

  it("never rebuilds a build where every provider succeeded, however much time passes", async () => {
    let clock = 1_000_000;
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-5-5" }],
    });
    const catalogue = new ModelCatalogue({
      providers: [anthropic],
      now: () => clock,
      failedBuildRetryMs: 60_000,
    });

    await catalogue.list();
    clock += 10 * 60_000;
    await catalogue.list();

    expect(anthropic.listCalls).toBe(1);
  });
});
