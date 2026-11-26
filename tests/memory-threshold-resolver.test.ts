import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal, insertConversation } from "./helpers/db.js";
import { resolveConsolidationThreshold } from "../src/memory/threshold-resolver.js";
import {
  DEFAULT_CONSOLIDATION_CONFIG,
  type ConsolidationConfig,
} from "../src/memory/consolidation-executor.js";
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
    return this.models;
  }
}

describe("resolveConsolidationThreshold", () => {
  let db: Knex;
  let principalId: string;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  const baseConfig: ConsolidationConfig = {
    ...DEFAULT_CONSOLIDATION_CONFIG,
    thresholdTokens: 8000,
  };

  it("returns the absolute thresholdTokens when thresholdPct is unset", async () => {
    const conversationId = await insertConversation(db, principalId, {
      model_alias: "default",
    });
    const aliases: AliasMap = { default: "anthropic/claude-haiku-4-5" };

    const result = await resolveConsolidationThreshold(
      db,
      conversationId,
      aliases,
      undefined,
      baseConfig,
    );
    expect(result).toBe(8000);
  });

  it("returns the absolute thresholdTokens when the catalogue is undefined", async () => {
    const conversationId = await insertConversation(db, principalId);
    const aliases: AliasMap = { default: "anthropic/claude-haiku-4-5" };
    const config = { ...baseConfig, thresholdPct: 40 };

    const result = await resolveConsolidationThreshold(
      db,
      conversationId,
      aliases,
      undefined,
      config,
    );
    expect(result).toBe(8000);
  });

  it("applies thresholdPct against the conversation's chat-alias ctx when the catalogue knows it", async () => {
    const conversationId = await insertConversation(db, principalId, {
      model_alias: "local-chat",
    });
    const aliases: AliasMap = {
      "local-chat": "cortex/qwen2:1.5b",
    };
    const cortex = new FakeProvider({
      name: "cortex",
      isLocal: true,
      models: [{ id: "cortex/qwen2:1.5b", contextTokens: 32_768 }],
    });
    const catalogue = new ModelCatalogue({ providers: [cortex], aliasMap: aliases });

    const config = { ...baseConfig, thresholdPct: 40 };
    const result = await resolveConsolidationThreshold(
      db,
      conversationId,
      aliases,
      catalogue,
      config,
    );
    // 32768 * 0.4 = 13107.2, floored.
    expect(result).toBe(13_107);
  });

  it("falls back to thresholdTokens when the model's ctx is unknown to the catalogue", async () => {
    const conversationId = await insertConversation(db, principalId, {
      model_alias: "mystery",
    });
    const aliases: AliasMap = { mystery: "cortex/mystery-model:1b" };
    const cortex = new FakeProvider({
      name: "cortex",
      isLocal: true,
      models: [{ id: "cortex/mystery-model:1b" }], // no contextTokens
    });
    const catalogue = new ModelCatalogue({ providers: [cortex], aliasMap: aliases });

    const config = { ...baseConfig, thresholdPct: 40 };
    const result = await resolveConsolidationThreshold(
      db,
      conversationId,
      aliases,
      catalogue,
      config,
    );
    expect(result).toBe(8000);
  });

  it("falls back to thresholdTokens when the alias can't be resolved", async () => {
    const conversationId = await insertConversation(db, principalId, {
      model_alias: "does-not-exist",
    });
    const aliases: AliasMap = {};
    const catalogue = new ModelCatalogue({ providers: [], aliasMap: aliases });
    const config = { ...baseConfig, thresholdPct: 40 };

    const result = await resolveConsolidationThreshold(
      db,
      conversationId,
      aliases,
      catalogue,
      config,
    );
    expect(result).toBe(8000);
  });

  it("uses 'default' when the conversation has no model_alias set", async () => {
    const conversationId = await insertConversation(db, principalId, {
      model_alias: null as unknown as string,
    });
    const aliases: AliasMap = {
      default: "anthropic/claude-haiku-4-5",
    };
    const anthropic = new FakeProvider({
      name: "anthropic",
      models: [{ id: "anthropic/claude-haiku-4-5", contextTokens: 200_000 }],
    });
    const catalogue = new ModelCatalogue({ providers: [anthropic], aliasMap: aliases });
    const config = { ...baseConfig, thresholdPct: 40 };

    const result = await resolveConsolidationThreshold(
      db,
      conversationId,
      aliases,
      catalogue,
      config,
    );
    expect(result).toBe(80_000);
  });

  it("produces distinct thresholds for conversations on different-ctx aliases", async () => {
    const cortexConvId = await insertConversation(db, principalId, {
      model_alias: "local-chat",
    });
    const anthropicConvId = await insertConversation(db, principalId, {
      model_alias: "chat",
    });
    const aliases: AliasMap = {
      "local-chat": "cortex/qwen2:1.5b",
      chat: "anthropic/claude-sonnet-4-6",
    };
    const providers = [
      new FakeProvider({
        name: "cortex",
        isLocal: true,
        models: [{ id: "cortex/qwen2:1.5b", contextTokens: 32_768 }],
      }),
      new FakeProvider({
        name: "anthropic",
        models: [{ id: "anthropic/claude-sonnet-4-6", contextTokens: 200_000 }],
      }),
    ];
    const catalogue = new ModelCatalogue({ providers, aliasMap: aliases });
    const config = { ...baseConfig, thresholdPct: 40 };

    const cortexThreshold = await resolveConsolidationThreshold(
      db,
      cortexConvId,
      aliases,
      catalogue,
      config,
    );
    const anthropicThreshold = await resolveConsolidationThreshold(
      db,
      anthropicConvId,
      aliases,
      catalogue,
      config,
    );

    expect(cortexThreshold).toBe(13_107);
    expect(anthropicThreshold).toBe(80_000);
    expect(cortexThreshold).toBeLessThan(anthropicThreshold);
  });
});
