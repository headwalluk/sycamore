/**
 * Tests for `generateContactHeadline` — the LLM wrapper that produces
 * the one-liner that lands in `metadata.headline` for each contact.
 *
 * The output is what the agent sees in every Flow A request via the
 * roster system block, so the post-processing (length cap, quote
 * stripping, newline collapse) matters: a stray "Sure, here's the
 * summary:" preface would land in the agent's prompt verbatim.
 *
 * The LLM is replaced with a `StubProvider` that returns whatever
 * canned reply the test sets up. Same pattern auto-title.test.ts
 * uses.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  registerProvider,
  clearProviders,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { generateContactHeadline } from "../src/contacts/headline-generator.js";

class StubProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  /** Last request the stub received — handy for asserting the prompt shape. */
  lastRequest: CanonicalRequest | null = null;
  constructor(private readonly reply: string | Error) {
    super();
  }
  async send(req: CanonicalRequest): Promise<CanonicalResponse> {
    this.lastRequest = req;
    if (this.reply instanceof Error) throw this.reply;
    return {
      provider: "anthropic",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text: this.reply }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

const ALIASES = { fast: "anthropic/claude-haiku-4-5" };

describe("generateContactHeadline", () => {
  let stub: StubProvider;

  beforeEach(() => {
    clearProviders();
  });

  afterEach(() => {
    clearProviders();
  });

  it("returns the model's reply trimmed", async () => {
    stub = new StubProvider("Elliot Cooke — Paul's business partner at Headwall");
    registerProvider(stub);

    const headline = await generateContactHeadline(
      { aliases: ALIASES, modelAlias: "fast" },
      { displayName: "Elliot Cooke", bio: "Paul's business partner. Cycling enthusiast." },
    );

    expect(headline).toBe("Elliot Cooke — Paul's business partner at Headwall");
  });

  it("strips surrounding straight quotes the model occasionally adds", async () => {
    stub = new StubProvider('"Sarah Lin — Paul\'s GP at the Bridgewater practice"');
    registerProvider(stub);

    const headline = await generateContactHeadline(
      { aliases: ALIASES, modelAlias: "fast" },
      { displayName: "Sarah Lin", bio: "Paul's GP." },
    );

    expect(headline).toBe("Sarah Lin — Paul's GP at the Bridgewater practice");
  });

  it("strips surrounding curly quotes", async () => {
    stub = new StubProvider("“Tom Yates — Paul’s brother-in-law”");
    registerProvider(stub);

    const headline = await generateContactHeadline(
      { aliases: ALIASES, modelAlias: "fast" },
      { displayName: "Tom Yates", bio: "Brother-in-law." },
    );

    expect(headline).toBe("Tom Yates — Paul’s brother-in-law");
  });

  it("collapses internal newlines to a single space", async () => {
    stub = new StubProvider("Elliot Cooke\n— business partner");
    registerProvider(stub);

    const headline = await generateContactHeadline(
      { aliases: ALIASES, modelAlias: "fast" },
      { displayName: "Elliot Cooke", bio: "..." },
    );

    expect(headline).toBe("Elliot Cooke — business partner");
  });

  it("truncates at 120 chars on a word boundary when over budget", async () => {
    const longReply =
      "Elliot Cooke — Paul's business partner at Headwall, " +
      "responsible for client engagement and contract negotiations across the EMEA region " +
      "since the 2024 restructuring";
    stub = new StubProvider(longReply);
    registerProvider(stub);

    const headline = await generateContactHeadline(
      { aliases: ALIASES, modelAlias: "fast" },
      { displayName: "Elliot Cooke", bio: "..." },
    );

    expect(headline.length).toBeLessThanOrEqual(120);
    // Truncation lands on a word boundary: the next char in the
    // original would be whitespace, so we didn't slice a word in two.
    expect(/\s/.test(longReply.charAt(headline.length))).toBe(true);
    expect(headline.startsWith("Elliot Cooke — Paul's business partner")).toBe(true);
  });

  it("throws when the model returns empty content", async () => {
    stub = new StubProvider("   \n  ");
    registerProvider(stub);

    await expect(
      generateContactHeadline(
        { aliases: ALIASES, modelAlias: "fast" },
        { displayName: "Elliot", bio: "..." },
      ),
    ).rejects.toThrow(/empty content/);
  });

  it("propagates provider errors so the caller can decide", async () => {
    stub = new StubProvider(new Error("upstream 500"));
    registerProvider(stub);

    await expect(
      generateContactHeadline(
        { aliases: ALIASES, modelAlias: "fast" },
        { displayName: "Elliot", bio: "..." },
      ),
    ).rejects.toThrow(/upstream 500/);
  });

  it("throws a clear error when the alias resolves to an unregistered provider", async () => {
    // No provider registered.
    await expect(
      generateContactHeadline(
        { aliases: ALIASES, modelAlias: "fast" },
        { displayName: "Elliot", bio: "..." },
      ),
    ).rejects.toThrow(/provider not registered/);
  });

  it("includes the display name and bio in the user message", async () => {
    stub = new StubProvider("ok");
    registerProvider(stub);

    await generateContactHeadline(
      { aliases: ALIASES, modelAlias: "fast" },
      { displayName: "Elliot Cooke", bio: "Business partner. Cyclist." },
    );

    expect(stub.lastRequest).not.toBeNull();
    const userMsg = stub.lastRequest!.messages[0];
    expect(userMsg.role).toBe("user");
    expect(userMsg.content).toContain("Elliot Cooke");
    expect(userMsg.content).toContain("Business partner. Cyclist.");
  });
});
