import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LocalProvider } from "../src/providers/local.js";
import { clearProviders } from "../src/providers/base.js";
import { initModelCatalogue, clearModelCatalogue } from "../src/providers/catalogue.js";
import type { CanonicalRequest } from "../src/providers/types.js";

describe("LocalProvider", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  const validResponse = {
    model: "llama3.2:3b",
    created_at: "2026-04-21T13:00:00Z",
    message: { role: "assistant" as const, content: "Hello from cortex." },
    done: true,
    done_reason: "stop",
    prompt_eval_count: 15,
    eval_count: 8,
    total_duration: 3_000_000_000,
  };

  beforeEach(() => {
    clearProviders();
    mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(validResponse),
    });
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearProviders();
  });

  function makeRequest(overrides: Partial<CanonicalRequest> = {}): CanonicalRequest {
    return {
      target: { provider: "cortex", model: "llama3.2:3b" },
      system: [{ text: "You are a helpful assistant." }],
      messages: [{ role: "user", content: "Hi" }],
      tools: [],
      maxTokens: 512,
      ...overrides,
    };
  }

  // ── Construction ───────────────────────────────────────────────

  it("carries the configured name as its identity", () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    expect(provider.name).toBe("cortex");
  });

  it("reports local-appropriate capabilities", () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    expect(provider.capabilities).toEqual({
      streaming: false,
      cacheControl: false,
      nativeTools: false,
    });
  });

  it("strips trailing slashes from the base URL", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000///" });
    await provider.send(makeRequest());
    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toBe("http://cortex.local:8000/api/chat");
  });

  it("rejects the openai protocol as not yet supported", () => {
    expect(
      () =>
        new LocalProvider({
          name: "cortex",
          baseUrl: "http://cortex.local:8000",
          protocol: "openai",
        }),
    ).toThrow(/protocol "openai" not yet supported/);
  });

  // ── Request shape ──────────────────────────────────────────────

  it("POSTs to /api/chat on the configured base URL", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(makeRequest());
    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://cortex.local:8000/api/chat");
    expect(options.method).toBe("POST");
  });

  it("sends stream:false to get a single non-streamed response", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(makeRequest());
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.stream).toBe(false);
  });

  it("flattens system blocks into a leading system message", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        system: [{ text: "Block A" }, { text: "Block B", cacheControl: "ephemeral" }],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.messages[0]).toEqual({ role: "system", content: "Block A\n\nBlock B" });
  });

  it("omits the system message when no system blocks are present", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(makeRequest({ system: [] }));
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.messages[0].role).toBe("user");
  });

  it("maps user + assistant history messages", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        system: [],
        messages: [
          { role: "user", content: "First" },
          { role: "assistant", content: "Second" },
          { role: "user", content: "Third" },
        ],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.messages).toEqual([
      { role: "user", content: "First" },
      { role: "assistant", content: "Second" },
      { role: "user", content: "Third" },
    ]);
  });

  it("always sends num_predict derived from maxTokens", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(makeRequest({ maxTokens: 256 }));
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.options.num_predict).toBe(256);
  });

  it("passes temperature, top_p and stop sequences through when set", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        temperature: 0.4,
        topP: 0.9,
        stopSequences: ["<end>"],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.options.temperature).toBe(0.4);
    expect(body.options.top_p).toBe(0.9);
    expect(body.options.stop).toEqual(["<end>"]);
  });

  it("omits optional generation params when not set", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(makeRequest());
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.options).toEqual({ num_predict: 512 });
  });

  // ── Auth header ────────────────────────────────────────────────

  it("adds Authorization: Bearer when apiKey is set", async () => {
    const provider = new LocalProvider({
      name: "cortex",
      baseUrl: "http://cortex.local:8000",
      apiKey: "sk-local-test",
    });
    await provider.send(makeRequest());
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-local-test");
  });

  it("omits Authorization when apiKey is not set", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(makeRequest());
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  // ── Response mapping ───────────────────────────────────────────

  it("maps a successful response to CanonicalResponse", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    const result = await provider.send(makeRequest());
    expect(result).toEqual({
      content: [{ type: "text", text: "Hello from cortex." }],
      stopReason: "end_turn",
      usage: { inputTokens: 15, outputTokens: 8 },
      model: "llama3.2:3b",
      provider: "cortex",
    });
  });

  it("maps done_reason 'length' to stopReason 'max_tokens'", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ...validResponse, done_reason: "length" }),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    const result = await provider.send(makeRequest());
    expect(result.stopReason).toBe("max_tokens");
  });

  it("maps an unknown done_reason to null stopReason", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ...validResponse, done_reason: "load" }),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    const result = await provider.send(makeRequest());
    expect(result.stopReason).toBeNull();
  });

  it("defaults usage tokens to zero when the runtime omits them", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          ...validResponse,
          prompt_eval_count: undefined,
          eval_count: undefined,
        }),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    const result = await provider.send(makeRequest());
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  // ── Error handling ─────────────────────────────────────────────

  it("throws with status + body on a non-ok HTTP response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: () => Promise.resolve("internal error"),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await expect(provider.send(makeRequest())).rejects.toThrow(/500.*internal error/);
  });

  it("throws when the runtime returns done:false (ignored stream flag)", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ...validResponse, done: false }),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await expect(provider.send(makeRequest())).rejects.toThrow(/stream:false/);
  });

  // ── Tool handling ──────────────────────────────────────────────

  it("does not include tools in the request body even when supplied", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        tools: [{ name: "shell_exec", description: "Run", input_schema: { type: "object" } }],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.tools).toBeUndefined();
  });

  // ── Pre-flight ctx check ────────────────────────────────────────

  it("refuses to dispatch when the request exceeds the model's context window (catalogue-informed)", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    initModelCatalogue({
      providers: [provider],
      aliasMap: {},
    });
    // Force the catalogue to return a tight ctx for this model.
    // FakeProvider-style override: swap listModels to hand back our ctx.
    // Easier: pre-build with the catalogue consulting provider.listModels,
    // which in the real LocalProvider hits /api/tags. We can stub fetch
    // to return one model with a 512 ctx so the catalogue picks it up.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          models: [{ name: "llama3.2:3b" }],
        }),
    });

    // But LocalProvider.listModels doesn't carry ctx (it's filled in by
    // defaults or operator override at the catalogue layer). So instead
    // we construct the catalogue with an operator override that pins
    // ctx low, then try to dispatch a request that blows past it.
    clearModelCatalogue();
    initModelCatalogue({
      providers: [provider],
      aliasMap: {},
      operatorOverrides: {
        "cortex/llama3.2:3b": { contextTokens: 512 },
      },
    });

    const hugeRequest = {
      target: { provider: "cortex", model: "llama3.2:3b" },
      system: [{ text: "x".repeat(10_000) }], // 2500 tokens — way over 512
      messages: [{ role: "user" as const, content: "Hi" }],
      tools: [],
      maxTokens: 512,
    };

    await expect(provider.send(hugeRequest)).rejects.toThrow(/512-token context window/);

    // And critically: the fetch to /api/chat was never made — the
    // pre-flight caught it at the provider edge.
    const chatCalls = mockFetch.mock.calls.filter((c) => {
      const url = c[0] as string;
      return url.endsWith("/api/chat");
    });
    expect(chatCalls).toHaveLength(0);

    clearModelCatalogue();
  });

  it("lets requests through when the catalogue isn't initialised (tests + bootstrapping)", async () => {
    // The default describe-block state: no initModelCatalogue call.
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    // This request would be rejected if the catalogue were present with
    // a tight ctx — here the catalogue is absent so the check is skipped.
    await provider.send(makeRequest({ system: [{ text: "x".repeat(10_000) }] }));
    // The request reached /api/chat.
    const chatCalls = mockFetch.mock.calls.filter((c) => (c[0] as string).endsWith("/api/chat"));
    expect(chatCalls.length).toBeGreaterThan(0);
  });

  it("drops non-text content blocks from history messages", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        system: [],
        messages: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "Let me check." },
              { type: "tool_use", id: "t1", name: "ls", input: {} },
            ],
          },
        ],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.messages[0]).toEqual({ role: "assistant", content: "Let me check." });
  });

  // ── Image + tool_result rendering (M33.6) ───────────────────────

  it("renders a top-level ImageBlock as a sized placeholder", async () => {
    // LocalProvider isn't vision-capable in v1; the placeholder makes
    // the elided bytes visible in the captured request rather than
    // dropping them silently.
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        system: [],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look at this:" },
              { type: "image", media_type: "image/png", data: "A".repeat(4096) },
            ],
          },
        ],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.messages[0].content).toBe("look at this:\n\n[image: image/png, 3 KB]");
  });

  it("renders a tool_result with string content as text (was previously dropped)", async () => {
    // Prior to M33.6, tool_result blocks in history were dropped
    // entirely. Rendering them as text gives the local model continuity
    // when an operator switches aliases mid-conversation.
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        system: [],
        messages: [
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t1", content: "README.md\nsrc/" }],
          },
        ],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.messages[0]).toEqual({ role: "user", content: "README.md\nsrc/" });
  });

  it("renders a tool_result with mixed text+image content as text + image placeholder", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        system: [],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t1",
                content: [
                  { type: "text", text: "captured frame" },
                  { type: "image", media_type: "image/jpeg", data: "A".repeat(40960) },
                ],
              },
            ],
          },
        ],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.messages[0].content).toBe("captured frame\n[image: image/jpeg, 30 KB]");
  });

  it("renders a tool_result with only images as just placeholders", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        system: [],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t1",
                content: [{ type: "image", media_type: "image/webp", data: "A".repeat(4096) }],
              },
            ],
          },
        ],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.messages[0].content).toBe("[image: image/webp, 3 KB]");
  });

  it("preserves canonical block ordering in the rendered string", async () => {
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    await provider.send(
      makeRequest({
        system: [],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "before" },
              { type: "image", media_type: "image/png", data: "AAAA" },
              { type: "text", text: "after" },
            ],
          },
        ],
      }),
    );
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    const lines = body.messages[0].content.split("\n\n");
    expect(lines[0]).toBe("before");
    expect(lines[1]).toMatch(/^\[image: image\/png,/);
    expect(lines[2]).toBe("after");
  });
});

describe("LocalProvider.listModels", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearProviders();
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearProviders();
  });

  // Real response shape captured from cortex.local on 2026-04-21.
  const cortexTagsResponse = {
    models: [
      {
        name: "llama3.2:3b",
        model: "llama3.2:3b",
        modified_at: "2026-04-21T11:35:03.981982918Z",
        size: 3370416230,
        details: { format: "hef", family: "llama3.2", parameter_size: "3B" },
      },
      {
        name: "qwen2.5-instruct:1.5b",
        model: "qwen2.5-instruct:1.5b",
        modified_at: "2026-04-21T13:08:20.228941250Z",
        size: 2359716464,
        details: { format: "hef", family: "qwen2.5", parameter_size: "1.5B" },
      },
    ],
  };

  it("returns models prefixed with the provider name from /api/tags", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(cortexTagsResponse),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });

    const models = await provider.listModels();
    expect(models).toEqual([{ id: "cortex/llama3.2:3b" }, { id: "cortex/qwen2.5-instruct:1.5b" }]);
  });

  it("hits /api/tags on the configured base URL", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ models: [] }),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });

    await provider.listModels();
    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toBe("http://cortex.local:8000/api/tags");
  });

  it("uses each instance's configured name as the id prefix", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ models: [{ name: "qwen2:1.5b", model: "qwen2:1.5b" }] }),
    });
    const cortex = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });
    const engram = new LocalProvider({ name: "engram", baseUrl: "http://engram.local:8000" });

    expect((await cortex.listModels())[0]!.id).toBe("cortex/qwen2:1.5b");
    expect((await engram.listModels())[0]!.id).toBe("engram/qwen2:1.5b");
  });

  it("sends Authorization header when apiKey is set", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ models: [] }),
    });
    const provider = new LocalProvider({
      name: "cortex",
      baseUrl: "http://cortex.local:8000",
      apiKey: "sk-local-test",
    });

    await provider.listModels();
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-local-test");
  });

  it("omits Authorization when apiKey is not set", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ models: [] }),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });

    await provider.listModels();
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it("falls back to the 'model' field when 'name' is missing", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ models: [{ model: "qwen2:1.5b" }] }),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });

    const models = await provider.listModels();
    expect(models).toEqual([{ id: "cortex/qwen2:1.5b" }]);
  });

  it("returns empty when the models array is missing", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });

    expect(await provider.listModels()).toEqual([]);
  });

  it("throws with status + body on a non-ok response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 502,
      text: () => Promise.resolve("bad gateway"),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });

    await expect(provider.listModels()).rejects.toThrow(/502.*bad gateway/);
  });

  it("does not populate modalities or contextTokens (Ollama-native omits them)", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(cortexTagsResponse),
    });
    const provider = new LocalProvider({ name: "cortex", baseUrl: "http://cortex.local:8000" });

    const models = await provider.listModels();
    for (const m of models) {
      expect(m.modalities).toBeUndefined();
      expect(m.contextTokens).toBeUndefined();
    }
  });
});
