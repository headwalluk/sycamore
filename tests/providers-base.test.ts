import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  ModelProvider,
  registerProvider,
  getProvider,
  listProviders,
  clearProviders,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";

class StubProvider extends ModelProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };

  constructor(name: string) {
    super();
    this.name = name;
  }

  async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
    return {
      content: [{ type: "text", text: "stub response" }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      model: "stub-model",
      provider: this.name,
    };
  }
}

describe("provider registry", () => {
  beforeEach(() => {
    clearProviders();
  });

  afterEach(() => {
    clearProviders();
  });

  it("registers and retrieves a provider", () => {
    const provider = new StubProvider("test");
    registerProvider(provider);
    expect(getProvider("test")).toBe(provider);
  });

  it("returns undefined for unregistered provider", () => {
    expect(getProvider("nonexistent")).toBeUndefined();
  });

  it("throws on duplicate registration", () => {
    registerProvider(new StubProvider("test"));
    expect(() => registerProvider(new StubProvider("test"))).toThrow(
      'Duplicate provider registration: "test"',
    );
  });

  it("lists registered provider names sorted", () => {
    registerProvider(new StubProvider("beta"));
    registerProvider(new StubProvider("alpha"));
    expect(listProviders()).toEqual(["alpha", "beta"]);
  });
});

describe("ModelProvider.listModels default", () => {
  it("returns an empty array so providers that don't override just drop out of the catalogue", async () => {
    const provider = new StubProvider("test");
    await expect(provider.listModels()).resolves.toEqual([]);
  });
});
