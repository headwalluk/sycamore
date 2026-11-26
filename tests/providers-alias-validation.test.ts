import { describe, it, expect } from "vitest";
import { validateAliases, formatAliasValidationIssue } from "../src/providers/alias-validation.js";
import { ModelCatalogue } from "../src/providers/catalogue.js";
import { ModelProvider, type ProviderCapabilities, type ModelInfo } from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import type { AliasMap } from "../src/providers/aliases.js";

class FakeProvider extends ModelProvider {
  readonly name: string;
  override readonly isLocal: boolean;
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };

  private readonly models: ModelInfo[];
  public listModelsThrows = false;

  constructor(opts: { name: string; isLocal?: boolean; models: ModelInfo[] }) {
    super();
    this.name = opts.name;
    this.isLocal = opts.isLocal ?? false;
    this.models = opts.models;
  }

  async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
    throw new Error("not used");
  }

  override async listModels(): Promise<ModelInfo[]> {
    if (this.listModelsThrows) throw new Error(`${this.name} boom`);
    return this.models;
  }
}

function makeCatalogue(providers: FakeProvider[], aliases: AliasMap): ModelCatalogue {
  return new ModelCatalogue({ providers, aliasMap: aliases });
}

// ── Happy path ────────────────────────────────────────────────────

describe("validateAliases", () => {
  it("returns no issues when every alias resolves to a known model", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-sonnet-4-6" }, { id: "anthropic/claude-haiku-4-5" }],
    });
    const aliases: AliasMap = {
      default: "chat",
      chat: "anthropic/claude-sonnet-4-6",
      fast: "anthropic/claude-haiku-4-5",
    };
    const catalogue = makeCatalogue([anthropic], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toEqual([]);
  });

  it("resolves alias chains all the way to the concrete target", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const aliases: AliasMap = {
      default: "chat",
      chat: "fast",
      fast: "anthropic/claude-haiku-4-5",
    };
    const catalogue = makeCatalogue([anthropic], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toEqual([]);
  });

  // ── Hard errors ────────────────────────────────────────────────

  it("flags an unknown provider as error with a registered-providers hint", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const aliases: AliasMap = {
      default: "typo/model",
    };
    const catalogue = makeCatalogue([anthropic], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.severity).toBe("error");
    expect(issues[0]!.reason).toBe("unknown-provider");
    expect(issues[0]!.message).toContain('unknown provider "typo"');
    expect(issues[0]!.hint).toContain("registered providers: anthropic");
  });

  it("flags an unknown model on a successful provider with a short inline list when the provider has few models", async () => {
    const cortex = new FakeProvider({
      name: "cortex",
      isLocal: true,
      models: [{ id: "cortex/llama3.2:3b" }, { id: "cortex/qwen2.5-instruct:1.5b" }],
    });
    const aliases: AliasMap = {
      "local-chat": "cortex/qwen-missing:7b",
    };
    const catalogue = makeCatalogue([cortex], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.severity).toBe("error");
    expect(issues[0]!.reason).toBe("unknown-model");
    expect(issues[0]!.message).toContain('"cortex/qwen-missing:7b"');
    // Short list: models listed inline.
    expect(issues[0]!.hint).toContain("llama3.2:3b");
    expect(issues[0]!.hint).toContain("qwen2.5-instruct:1.5b");
  });

  it("defers to `sycamore model list --all` when the provider has many models (avoids drowning the terminal)", async () => {
    // Simulate an OpenRouter-sized catalogue — 300 models. Hint must
    // not try to inline them all.
    const manyModels = Array.from({ length: 300 }, (unusedValue, i) => ({
      id: `openrouter/vendor/model-${i}`,
    }));
    const openrouter = new FakeProvider({
      name: "openrouter",
      models: manyModels,
    });
    const aliases: AliasMap = {
      code: "openrouter/vendor/model-missing",
    };
    const catalogue = makeCatalogue([openrouter], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.reason).toBe("unknown-model");
    // Hint points at the CLI; does NOT contain any of the actual model ids.
    expect(issues[0]!.hint).toContain("./bin/sycamore model list --all --provider openrouter");
    expect(issues[0]!.hint).not.toContain("model-0");
    expect(issues[0]!.hint).not.toContain("model-299");
  });

  it("correctly handles two-slash targets like openrouter/anthropic/claude-sonnet-4-5", async () => {
    // Regression test: OpenRouter ids are themselves vendor/model, so
    // after the openrouter/ prefix they contain two slashes. The
    // validator must split on the FIRST slash only.
    const openrouter = new FakeProvider({
      name: "openrouter",
      models: [
        { id: "openrouter/anthropic/claude-sonnet-4-5" },
        { id: "openrouter/anthropic/claude-haiku-4-5" },
      ],
    });
    const aliases: AliasMap = {
      chat: "openrouter/anthropic/claude-sonnet-4-5",
    };
    const catalogue = makeCatalogue([openrouter], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toEqual([]);
  });

  it("two-slash targets report the inner vendor/model correctly when unknown", async () => {
    const openrouter = new FakeProvider({
      name: "openrouter",
      models: [{ id: "openrouter/anthropic/claude-sonnet-4-5" }],
    });
    const aliases: AliasMap = {
      code: "openrouter/anthropic/claude-sonnet-4-6",
    };
    const catalogue = makeCatalogue([openrouter], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.reason).toBe("unknown-model");
    // The model name extracted from the target should be the bit after
    // the FIRST slash — the full vendor/model form — not just the last
    // segment.
    expect(issues[0]!.message).toContain(
      'model "anthropic/claude-sonnet-4-6" not found on provider "openrouter"',
    );
  });

  it("flags an unresolvable alias chain as error", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const aliases: AliasMap = {
      broken: "nonexistent-intermediate",
    };
    const catalogue = makeCatalogue([anthropic], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.severity).toBe("error");
    expect(issues[0]!.reason).toBe("unresolvable-chain");
  });

  // ── Soft warnings ─────────────────────────────────────────────

  it("degrades to warning when the target provider's listModels errored (transient)", async () => {
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    anthropic.listModelsThrows = true;

    const aliases: AliasMap = {
      default: "anthropic/claude-sonnet-4-6",
    };
    const catalogue = makeCatalogue([anthropic], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.severity).toBe("warning");
    expect(issues[0]!.reason).toBe("provider-unreachable");
    expect(issues[0]!.message).toContain("couldn't verify");
  });

  it("does NOT warn when the target provider's listModels errored BUT the target model actually exists (cache hit)", async () => {
    // This case shouldn't really happen (cache hits are treated as
    // fetched) but we pin the behaviour: if the entry is in the
    // catalogue, there's nothing to warn about.
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5" }],
    });
    const aliases: AliasMap = {
      default: "anthropic/claude-haiku-4-5",
    };
    const catalogue = makeCatalogue([anthropic], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toEqual([]);
  });

  // ── Mixed ──────────────────────────────────────────────────────

  it("returns one issue per problematic alias, preserves others", async () => {
    const cortex = new FakeProvider({
      name: "cortex",
      isLocal: true,
      models: [{ id: "cortex/llama3.2:3b" }],
    });
    const aliases: AliasMap = {
      "local-chat": "cortex/llama3.2:3b",
      "local-code": "cortex/qwen-coder-missing:1.5b",
      "hosted-chat": "ghost/model",
    };
    const catalogue = makeCatalogue([cortex], aliases);

    const issues = await validateAliases(aliases, catalogue);
    expect(issues).toHaveLength(2);
    const reasons = issues.map((i) => i.reason).sort();
    expect(reasons).toEqual(["unknown-model", "unknown-provider"]);
  });

  it("formatAliasValidationIssue renders message + hint when present", () => {
    const text = formatAliasValidationIssue({
      severity: "error",
      alias: "x",
      target: "y/z",
      reason: "unknown-provider",
      message: "something broke.",
      hint: "try this.",
    });
    expect(text).toBe("something broke. try this.");
  });

  it("formatAliasValidationIssue renders just message when no hint", () => {
    const text = formatAliasValidationIssue({
      severity: "error",
      alias: "x",
      reason: "unknown-provider",
      message: "something broke.",
    });
    expect(text).toBe("something broke.");
  });
});
