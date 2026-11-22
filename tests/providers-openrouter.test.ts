import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  flattenSystemBlocks,
  mapMessagesToOpenAI,
  mapToolDefs,
  mapOpenAIResponse,
  mapOpenAIUsage,
  type OpenAIChatCompletion,
} from "../src/providers/openai-format.js";
import { OpenRouterProvider } from "../src/providers/openrouter.js";
import { clearProviders } from "../src/providers/base.js";
import type { CanonicalMessage, CanonicalToolDef, SystemBlock } from "../src/providers/types.js";

// ── flattenSystemBlocks ──────────────────────────────────────────

describe("flattenSystemBlocks", () => {
  it("joins multiple blocks with double newline", () => {
    const blocks: SystemBlock[] = [
      { text: "You are a helpful agent." },
      { text: "You remember everything." },
      { text: "Be concise." },
    ];
    expect(flattenSystemBlocks(blocks)).toBe(
      "You are a helpful agent.\n\nYou remember everything.\n\nBe concise.",
    );
  });

  it("returns a single block unchanged", () => {
    expect(flattenSystemBlocks([{ text: "Solo block." }])).toBe("Solo block.");
  });

  it("returns empty string for empty array", () => {
    expect(flattenSystemBlocks([])).toBe("");
  });

  it("drops cacheControl hints silently", () => {
    const blocks: SystemBlock[] = [
      { text: "Block A", cacheControl: "ephemeral" },
      { text: "Block B" },
    ];
    expect(flattenSystemBlocks(blocks)).toBe("Block A\n\nBlock B");
  });
});

// ── mapMessagesToOpenAI ──────────────────────────────────────────

describe("mapMessagesToOpenAI", () => {
  it("maps a simple string user message", () => {
    const messages: CanonicalMessage[] = [{ role: "user", content: "Hello" }];
    expect(mapMessagesToOpenAI(messages)).toEqual([{ role: "user", content: "Hello" }]);
  });

  it("maps a simple string assistant message", () => {
    const messages: CanonicalMessage[] = [{ role: "assistant", content: "Hi there" }];
    expect(mapMessagesToOpenAI(messages)).toEqual([{ role: "assistant", content: "Hi there" }]);
  });

  it("maps an assistant message with text + tool_use blocks", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check that." },
          {
            type: "tool_use",
            id: "call_1",
            name: "shell_exec",
            input: { command: "ls" },
          },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toEqual([
      {
        role: "assistant",
        content: "Let me check that.",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "shell_exec", arguments: '{"command":"ls"}' },
          },
        ],
      },
    ]);
  });

  it("sets content to null when assistant has only tool_use blocks", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_1", name: "fetch", input: { url: "http://example.com" } },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result[0].content).toBeNull();
    expect(result[0].tool_calls).toHaveLength(1);
  });

  it("maps user message with tool_result blocks into separate role:tool messages", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "file1.ts\nfile2.ts" },
          { type: "tool_result", tool_use_id: "call_2", content: "OK" },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toEqual([
      { role: "tool", tool_call_id: "call_1", content: "file1.ts\nfile2.ts" },
      { role: "tool", tool_call_id: "call_2", content: "OK" },
    ]);
  });

  it("maps mixed tool_result + text into tool messages then user message", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "done" },
          { type: "text", text: "Thanks, now continue." },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toEqual([
      { role: "tool", tool_call_id: "call_1", content: "done" },
      { role: "user", content: "Thanks, now continue." },
    ]);
  });

  it("preserves tool_result content as-is including is_error results", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "Permission denied",
            is_error: true,
          },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toEqual([
      { role: "tool", tool_call_id: "call_1", content: "Permission denied" },
    ]);
  });

  it("handles multiple tool_use blocks in one assistant message", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_1", name: "read", input: { path: "/a" } },
          { type: "tool_use", id: "call_2", name: "read", input: { path: "/b" } },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(1);
    expect(result[0].tool_calls).toHaveLength(2);
    expect(result[0].content).toBeNull();
  });

  it("produces no user message when user content has only tool_results", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "output" }],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("tool");
  });

  it("maps a full conversation with tool round-trip", () => {
    const messages: CanonicalMessage[] = [
      { role: "user", content: "List files" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Sure." },
          { type: "tool_use", id: "call_1", name: "shell_exec", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "README.md\nsrc/" }],
      },
      { role: "assistant", content: "I see README.md and src/." },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(4);
    expect(result[0]).toEqual({ role: "user", content: "List files" });
    expect(result[1].role).toBe("assistant");
    expect(result[1].tool_calls).toHaveLength(1);
    expect(result[2]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "README.md\nsrc/",
    });
    expect(result[3]).toEqual({ role: "assistant", content: "I see README.md and src/." });
  });
});

// ── mapMessagesToOpenAI — image content (M33.5) ───────────────────

describe("mapMessagesToOpenAI — image content", () => {
  it("maps a top-level user image to image_url content parts with a data: URI", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "look at this:" },
          { type: "image", media_type: "image/png", data: "AAAA" },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe("user");
    expect(result[0].content).toEqual([
      { type: "text", text: "look at this:" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ]);
  });

  it("preserves canonical block order in the user message content parts", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "before" },
          { type: "image", media_type: "image/jpeg", data: "AAAA" },
          { type: "text", text: "after" },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result[0].content).toEqual([
      { type: "text", text: "before" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
      { type: "text", text: "after" },
    ]);
  });

  it("keeps the legacy string content shape when no image is present", () => {
    // Regression guard: an all-text user message must still emit
    // string content, not a single-element content-parts array. Plenty
    // of existing tests depend on this.
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "hello" },
          { type: "text", text: "world" },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result[0].content).toBe("hello\nworld");
  });

  it("emits the tool message with text only and a follow-up user message for the image", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [
              { type: "text", text: "captured a frame" },
              { type: "image", media_type: "image/png", data: "BBBB" },
            ],
          },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "captured a frame\n\n[Attached: 1 image — see following user message.]",
    });
    expect(result[1]).toEqual({
      role: "user",
      content: [{ type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } }],
    });
  });

  it("uses pluralised note when a tool_result carries multiple images", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [
              { type: "text", text: "two frames" },
              { type: "image", media_type: "image/jpeg", data: "AAAA" },
              { type: "image", media_type: "image/png", data: "BBBB" },
            ],
          },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(2);
    expect(result[0].content).toBe(
      "two frames\n\n[Attached: 2 images — see following user message.]",
    );
    expect(result[1].content).toHaveLength(2);
  });

  it("emits an empty-text tool message + note when a tool_result carries only images", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [{ type: "image", media_type: "image/webp", data: "AAAA" }],
          },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result[0].content).toBe("[Attached: 1 image — see following user message.]");
  });

  it("preserves the legacy string-content path with no follow-up user message", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "plain text result" }],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "plain text result",
    });
  });

  it("bundles images from multiple tool_results into ONE follow-up user message", () => {
    // The wire shape we produce — `tool, tool, user(image, image)` —
    // sidesteps the "can user appear between two tool messages?" question
    // by emitting all tool messages contiguously, then one user message
    // with all collected images.
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [
              { type: "text", text: "first" },
              { type: "image", media_type: "image/png", data: "AAAA" },
            ],
          },
          {
            type: "tool_result",
            tool_use_id: "call_2",
            content: [
              { type: "text", text: "second" },
              { type: "image", media_type: "image/jpeg", data: "BBBB" },
            ],
          },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(3);
    expect(result[0].role).toBe("tool");
    expect(result[0].tool_call_id).toBe("call_1");
    expect(result[1].role).toBe("tool");
    expect(result[1].tool_call_id).toBe("call_2");
    expect(result[2].role).toBe("user");
    expect(result[2].content).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB" } },
    ]);
  });

  it("renders all four supported mime types verbatim in the data URI", () => {
    const cases: Array<{ mime: string; expected: string }> = [
      { mime: "image/jpeg", expected: "data:image/jpeg;base64,XXXX" },
      { mime: "image/png", expected: "data:image/png;base64,XXXX" },
      { mime: "image/webp", expected: "data:image/webp;base64,XXXX" },
      { mime: "image/gif", expected: "data:image/gif;base64,XXXX" },
    ];
    for (const c of cases) {
      const result = mapMessagesToOpenAI([
        { role: "user", content: [{ type: "image", media_type: c.mime, data: "XXXX" }] },
      ]);
      expect(result[0].content).toEqual([{ type: "image_url", image_url: { url: c.expected } }]);
    }
  });

  it("does not emit a tool-image follow-up when no tool_result carries an image", () => {
    const messages: CanonicalMessage[] = [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "no image" },
          { type: "tool_result", tool_use_id: "call_2", content: "still no image" },
        ],
      },
    ];

    const result = mapMessagesToOpenAI(messages);
    expect(result).toHaveLength(2);
    expect(result.every((m) => m.role === "tool")).toBe(true);
  });
});

// ── mapToolDefs ──────────────────────────────────────────────────

describe("mapToolDefs", () => {
  it("wraps canonical tool defs in OpenAI function envelope", () => {
    const tools: CanonicalToolDef[] = [
      {
        name: "shell_exec",
        description: "Run a shell command",
        input_schema: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      },
    ];

    expect(mapToolDefs(tools)).toEqual([
      {
        type: "function",
        function: {
          name: "shell_exec",
          description: "Run a shell command",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      },
    ]);
  });

  it("returns empty array for no tools", () => {
    expect(mapToolDefs([])).toEqual([]);
  });
});

// ── mapOpenAIResponse ────────────────────────────────────────────

describe("mapOpenAIResponse", () => {
  function makeCompletion(
    overrides: Partial<OpenAIChatCompletion["choices"][0]> = {},
    usage = { prompt_tokens: 100, completion_tokens: 50 },
  ): OpenAIChatCompletion {
    const message = {
      role: "assistant" as const,
      content: "Hello" as string | null,
      ...overrides.message,
    };
    const finish_reason = overrides.finish_reason ?? "stop";
    return {
      id: "chatcmpl-test",
      model: "google/gemini-2.5-flash",
      choices: [{ index: 0, message, finish_reason }],
      usage,
    };
  }

  it("maps a text-only response to a single TextBlock", () => {
    const { content, stopReason } = mapOpenAIResponse(makeCompletion());
    expect(content).toEqual([{ type: "text", text: "Hello" }]);
    expect(stopReason).toBe("end_turn");
  });

  it("maps tool_calls to ToolUseBlock array", () => {
    const { content, stopReason } = mapOpenAIResponse(
      makeCompletion({
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "shell_exec", arguments: '{"command":"ls"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      }),
    );

    expect(content).toEqual([
      { type: "tool_use", id: "call_1", name: "shell_exec", input: { command: "ls" } },
    ]);
    expect(stopReason).toBe("tool_use");
  });

  it("maps mixed content + tool_calls", () => {
    const { content } = mapOpenAIResponse(
      makeCompletion({
        message: {
          role: "assistant",
          content: "Let me check.",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "fetch", arguments: '{"url":"http://example.com"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      }),
    );

    expect(content).toHaveLength(2);
    expect(content[0]).toEqual({ type: "text", text: "Let me check." });
    expect(content[1].type).toBe("tool_use");
  });

  it("maps finish_reason 'length' to 'max_tokens'", () => {
    const { stopReason } = mapOpenAIResponse(makeCompletion({ finish_reason: "length" }));
    expect(stopReason).toBe("max_tokens");
  });

  it("maps unknown finish_reason to null", () => {
    const { stopReason } = mapOpenAIResponse(makeCompletion({ finish_reason: "content_filter" }));
    expect(stopReason).toBeNull();
  });

  it("handles null content gracefully", () => {
    const { content } = mapOpenAIResponse(
      makeCompletion({ message: { role: "assistant", content: null } }),
    );
    expect(content).toEqual([]);
  });

  it("throws on empty choices", () => {
    const completion: OpenAIChatCompletion = {
      id: "chatcmpl-test",
      model: "test",
      choices: [],
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    };
    expect(() => mapOpenAIResponse(completion)).toThrow("no choices");
  });

  it("handles malformed tool call arguments gracefully", () => {
    const { content } = mapOpenAIResponse(
      makeCompletion({
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "shell_exec", arguments: "not valid json" },
            },
          ],
        },
        finish_reason: "tool_calls",
      }),
    );

    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("tool_use");
    // Falls back to raw string as input.
    expect((content[0] as { input: unknown }).input).toBe("not valid json");
  });
});

// ── mapOpenAIUsage ───────────────────────────────────────────────

describe("mapOpenAIUsage", () => {
  it("maps prompt_tokens and completion_tokens to canonical fields", () => {
    expect(mapOpenAIUsage({ prompt_tokens: 150, completion_tokens: 75 })).toEqual({
      inputTokens: 150,
      outputTokens: 75,
    });
  });

  it("defaults to zero when the usage block is undefined (does not throw)", () => {
    expect(mapOpenAIUsage(undefined)).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("defaults to zero when the usage block is null", () => {
    expect(mapOpenAIUsage(null)).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});

// ── OpenRouterProvider.send ──────────────────────────────────────

describe("OpenRouterProvider.send", () => {
  let provider: OpenRouterProvider;
  let mockFetch: ReturnType<typeof vi.fn>;

  const validCompletion: OpenAIChatCompletion = {
    id: "chatcmpl-abc",
    model: "google/gemini-2.5-flash",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "Hello from OpenRouter!" },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 50, completion_tokens: 20 },
  };

  beforeEach(() => {
    clearProviders();
    mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(validCompletion),
    });
    vi.stubGlobal("fetch", mockFetch);
    provider = new OpenRouterProvider("sk-or-test-key", "https://mock.openrouter.test/api/v1");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearProviders();
  });

  function makeRequest(
    overrides: Record<string, unknown> = {},
  ): Parameters<OpenRouterProvider["send"]>[0] {
    return {
      target: { provider: "openrouter", model: "google/gemini-2.5-flash" },
      system: [{ text: "You are helpful." }],
      messages: [{ role: "user" as const, content: "Hi" }],
      tools: [],
      maxTokens: 1024,
      ...overrides,
    };
  }

  it("sends correct headers", async () => {
    await provider.send(makeRequest());
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer sk-or-test-key");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["HTTP-Referer"]).toBe("https://github.com/sycamore-agent");
    expect(headers["X-Title"]).toBe("Sycamore");
  });

  it("gives the request a deadline that also covers reading the reply", async () => {
    await provider.send(makeRequest());
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends to the correct URL", async () => {
    await provider.send(makeRequest());
    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toBe("https://mock.openrouter.test/api/v1/chat/completions");
  });

  it("passes the model string from target.model", async () => {
    await provider.send(makeRequest());
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string) as Record<string, unknown>;
    expect(body.model).toBe("google/gemini-2.5-flash");
  });

  it("includes a system message when system blocks are present", async () => {
    await provider.send(makeRequest({ system: [{ text: "Be helpful." }, { text: "Be kind." }] }));
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[0]).toEqual({ role: "system", content: "Be helpful.\n\nBe kind." });
  });

  it("omits system message when system blocks are empty", async () => {
    await provider.send(makeRequest({ system: [] }));
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string) as { messages: Array<{ role: string }> };
    expect(body.messages[0].role).toBe("user");
  });

  it("includes tools when tools array is non-empty", async () => {
    await provider.send(
      makeRequest({
        tools: [
          { name: "shell_exec", description: "Run a command", input_schema: { type: "object" } },
        ],
      }),
    );
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string) as { tools: unknown[] };
    expect(body.tools).toHaveLength(1);
  });

  it("omits tools field when tools array is empty", async () => {
    await provider.send(makeRequest({ tools: [] }));
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string) as Record<string, unknown>;
    expect(body.tools).toBeUndefined();
  });

  it("passes temperature and topP when provided", async () => {
    await provider.send(makeRequest({ temperature: 0.7, topP: 0.9 }));
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string) as Record<string, unknown>;
    expect(body.temperature).toBe(0.7);
    expect(body.top_p).toBe(0.9);
  });

  it("omits temperature and topP for a model that deprecates sampling params", async () => {
    await provider.send(
      makeRequest({
        target: { provider: "openrouter", model: "anthropic/claude-opus-4-8" },
        temperature: 0.7,
        topP: 0.9,
      }),
    );
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string) as Record<string, unknown>;
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
  });

  it("maps stopSequences to the 'stop' field", async () => {
    await provider.send(makeRequest({ stopSequences: ["END", "STOP"] }));
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string) as Record<string, unknown>;
    expect(body.stop).toEqual(["END", "STOP"]);
  });

  it("returns a well-formed CanonicalResponse", async () => {
    const response = await provider.send(makeRequest());
    expect(response).toEqual({
      content: [{ type: "text", text: "Hello from OpenRouter!" }],
      stopReason: "end_turn",
      usage: { inputTokens: 50, outputTokens: 20 },
      model: "google/gemini-2.5-flash",
      provider: "openrouter",
    });
  });

  it("does not throw when the model omits the usage block (defaults tokens to 0)", async () => {
    // Regression: a completion with no `usage` field used to crash
    // mapOpenAIUsage on `undefined.prompt_tokens`, failing an otherwise-
    // successful turn — which recorded every queue_drain program iteration as
    // a failure.
    const noUsage = {
      id: "chatcmpl-nousage",
      model: "google/gemini-2.5-flash",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "done" },
          finish_reason: "stop",
        },
      ],
      // usage deliberately absent
    };
    mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(noUsage) });

    const response = await provider.send(makeRequest());
    expect(response.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(response.content).toEqual([{ type: "text", text: "done" }]);
    expect(response.stopReason).toBe("end_turn");
  });

  it("throws on non-200 HTTP response with status and body", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: () => Promise.resolve('{"error":"rate limited"}'),
    });

    await expect(provider.send(makeRequest())).rejects.toThrow(
      'OpenRouter API error (429): {"error":"rate limited"}',
    );
  });

  it("throws on network error", async () => {
    mockFetch.mockRejectedValue(new Error("fetch failed"));
    await expect(provider.send(makeRequest())).rejects.toThrow("fetch failed");
  });
});

describe("OpenRouterProvider.listModels", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let provider: OpenRouterProvider;

  beforeEach(() => {
    clearProviders();
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    provider = new OpenRouterProvider("sk-or-test", "https://mock.openrouter.test/api/v1");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearProviders();
  });

  it("returns models prefixed with 'openrouter/' and carries context_length through", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [
            {
              id: "anthropic/claude-sonnet-4-5",
              context_length: 200000,
              architecture: { input_modalities: ["text", "image"] },
            },
            {
              id: "meta-llama/llama-3.3-70b-instruct",
              context_length: 131072,
              architecture: { input_modalities: ["text"] },
            },
          ],
        }),
    });

    const models = await provider.listModels();
    expect(models).toEqual([
      {
        id: "openrouter/anthropic/claude-sonnet-4-5",
        contextTokens: 200000,
        modalities: "text+image",
      },
      {
        id: "openrouter/meta-llama/llama-3.3-70b-instruct",
        contextTokens: 131072,
        modalities: "text",
      },
    ]);
  });

  it("hits /models on the configured base URL with Bearer auth", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [] }),
    });

    await provider.listModels();
    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://mock.openrouter.test/api/v1/models");
    const headers = options.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-or-test");
  });

  it("falls back to legacy architecture.modality string when input_modalities is absent", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [
            {
              id: "legacy-vision/model",
              context_length: 8192,
              architecture: { modality: "text+image->text" },
            },
            {
              id: "legacy-text/model",
              context_length: 4096,
              architecture: { modality: "text->text" },
            },
          ],
        }),
    });

    const models = await provider.listModels();
    expect(models[0]!.modalities).toBe("text+image");
    expect(models[1]!.modalities).toBe("text");
  });

  it("leaves modalities undefined when the architecture block can't be classified", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [
            { id: "weird/model", context_length: 8192, architecture: {} },
            { id: "no-arch/model", context_length: 8192 },
          ],
        }),
    });

    const models = await provider.listModels();
    expect(models[0]!.modalities).toBeUndefined();
    expect(models[1]!.modalities).toBeUndefined();
  });

  it("skips entries missing an id", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [{ id: "valid/model" }, { context_length: 1000 }],
        }),
    });

    const models = await provider.listModels();
    expect(models.map((m) => m.id)).toEqual(["openrouter/valid/model"]);
  });

  it("returns empty when data is missing or not an array", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({}),
    });
    expect(await provider.listModels()).toEqual([]);
  });

  it("throws with status + body on a non-ok response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      text: () => Promise.resolve("forbidden"),
    });

    await expect(provider.listModels()).rejects.toThrow(/403.*forbidden/);
  });
});
