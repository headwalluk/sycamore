/**
 * Tests for M33.2 — the widened `ModelModalities` union and the
 * `lookupTargetModalities` helper that dispatch sites use to populate
 * `ToolContext.modelModalities`.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  isModelModalities,
  ModelProvider,
  type ModelInfo,
  type ModelModalities,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import {
  clearModelCatalogue,
  initModelCatalogue,
  lookupTargetModalities,
  ModelCatalogue,
} from "../src/providers/catalogue.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";

// ── Test fake ─────────────────────────────────────────────────────

class FakeProvider extends ModelProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };
  private readonly models: ModelInfo[];

  constructor(name: string, models: ModelInfo[]) {
    super();
    this.name = name;
    this.models = models;
  }

  async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
    throw new Error("not used in modality tests");
  }

  override async listModels(): Promise<ModelInfo[]> {
    return this.models;
  }
}

// ── isModelModalities ─────────────────────────────────────────────

describe("isModelModalities", () => {
  it("accepts every variant in the union", () => {
    const variants: ModelModalities[] = ["text", "text+image", "text+image+audio", "text+audio"];
    for (const v of variants) {
      expect(isModelModalities(v)).toBe(true);
    }
  });

  it("rejects strings outside the union", () => {
    expect(isModelModalities("text+video")).toBe(false);
    expect(isModelModalities("audio")).toBe(false);
    expect(isModelModalities("image")).toBe(false);
    expect(isModelModalities("")).toBe(false);
  });

  it("rejects non-string inputs", () => {
    expect(isModelModalities(undefined)).toBe(false);
    expect(isModelModalities(null)).toBe(false);
    expect(isModelModalities(42)).toBe(false);
    expect(isModelModalities({})).toBe(false);
    expect(isModelModalities([])).toBe(false);
  });
});

// ── lookupTargetModalities ────────────────────────────────────────

describe("lookupTargetModalities", () => {
  afterEach(() => {
    clearModelCatalogue();
  });

  it("returns undefined when the catalogue isn't initialised", async () => {
    clearModelCatalogue();
    const result = await lookupTargetModalities({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
    });
    expect(result).toBeUndefined();
  });

  it("returns the modalities of a known model", async () => {
    const provider = new FakeProvider("anthropic", [
      { id: "anthropic/claude-sonnet-4-5", modalities: "text+image", contextTokens: 200_000 },
    ]);
    const catalogue = new ModelCatalogue({ providers: [provider] });
    initModelCatalogue({ providers: [provider] });

    // Prime the catalogue via the singleton so the lookup helper finds it.
    await catalogue.list();
    // Reset and use initModelCatalogue's singleton via the helper.
    const result = await lookupTargetModalities({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
    });
    expect(result).toBe("text+image");
  });

  it("falls back to the family defaults for a model not in the catalogue", async () => {
    // A model missing from the catalogue (its provider's model list
    // failed, or it's newer than the list) used to come back undefined,
    // which made a vision model look text-only.
    const provider = new FakeProvider("anthropic", [
      { id: "anthropic/claude-sonnet-4-5", modalities: "text+image" },
    ]);
    initModelCatalogue({ providers: [provider] });

    const result = await lookupTargetModalities({
      provider: "anthropic",
      model: "claude-not-a-real-model",
    });
    expect(result).toBe("text+image");
  });

  it("returns undefined for a model not in the catalogue that the defaults don't know", async () => {
    const provider = new FakeProvider("cortex", [{ id: "cortex/known:1b" }]);
    initModelCatalogue({ providers: [provider] });

    const result = await lookupTargetModalities({
      provider: "cortex",
      model: "mystery:1b",
    });
    expect(result).toBeUndefined();
  });

  it("returns undefined when the model exists but its modality is absent", async () => {
    const provider = new FakeProvider("cortex", [
      // No modalities field; catalogue's family-defaults table won't fill
      // it either because `mystery` isn't a known prefix.
      { id: "cortex/mystery:1b" },
    ]);
    initModelCatalogue({ providers: [provider] });

    const result = await lookupTargetModalities({
      provider: "cortex",
      model: "mystery:1b",
    });
    expect(result).toBeUndefined();
  });

  it("propagates a model-defaults-derived modality when the provider omits it", async () => {
    // The family-defaults table sets text+image for claude-* prefixes,
    // so a provider that doesn't report modalities should still surface
    // text+image via the catalogue's enrichment pass.
    const provider = new FakeProvider("anthropic", [{ id: "anthropic/claude-sonnet-4-5" }]);
    initModelCatalogue({ providers: [provider] });

    const result = await lookupTargetModalities({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
    });
    expect(result).toBe("text+image");
  });
});
