import { describe, it, expect, vi } from "vitest";
import {
  dispatchWithToolLoop,
  executeTools,
  type DispatchProgressEvent,
} from "../src/chat/dispatch.js";
import { toolResultRedactor } from "../src/lib/secret-redactor.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type {
  CanonicalRequest,
  CanonicalResponse,
  ContentBlock,
  ToolUseBlock,
} from "../src/providers/types.js";
import type { Tool, ToolContext } from "../src/tools/types.js";

function makeEchoTool(name: string, returnValue: unknown, shouldThrow = false): Tool {
  return {
    name,
    description: "test tool",
    input_schema: { type: "object", additionalProperties: true },
    category: "introspection",
    capability_tags: [],
    required_scopes: [],
    available_in: ["always"],
    timeout_seconds: 5,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: true,
    toCanonicalSchema() {
      return { name: this.name, description: this.description, input_schema: this.input_schema };
    },
    async handler() {
      if (shouldThrow) {
        throw new Error("boom");
      }
      return { success: true, content: returnValue };
    },
  };
}

function makeRegistry(tools: Tool[]): ToolRegistry {
  const registry = new ToolRegistry("development");
  for (const tool of tools) {
    registry.register(tool);
  }
  return registry;
}

const baseRequest: CanonicalRequest = {
  target: { provider: "anthropic", model: "claude-sonnet-4-6" },
  system: [],
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  maxTokens: 1024,
};

const baseContext: ToolContext = { env: "development", flow: "conversation" };

const EXPLANATION =
  "Something went wrong: my reply was cut off before the file was written. I suggest writing it in sections.";

function cutOffResponse(): CanonicalResponse {
  return {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    content: [
      { type: "text", text: "I'll write it now." },
      { type: "tool_use", id: "tu_truncated", name: "file_write", input: {} },
    ],
    stopReason: "max_tokens",
    usage: { inputTokens: 12, outputTokens: 1024 },
  };
}

function explanationResponse(): CanonicalResponse {
  return {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    content: [{ type: "text", text: EXPLANATION }],
    stopReason: "end_turn",
    usage: { inputTokens: 20, outputTokens: 40 },
  };
}

describe("dispatchWithToolLoop", () => {
  it("returns immediately when the model produces a non-tool response", async () => {
    const response: CanonicalResponse = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "hi there" }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
    const provider = { send: vi.fn().mockResolvedValue(response) };
    const registry = makeRegistry([]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
    });

    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(result.response).toBe(response);
    expect(result.allContent).toEqual(response.content);
    expect(result.allToolResults).toEqual([]);
    expect(result.totalUsage).toEqual({ inputTokens: 10, outputTokens: 5 });
    // Natural end: cap-hit signal is not set.
    expect(result.hitMaxToolRounds).toBeUndefined();
  });

  it("loops when the model returns tool_use and stops on end_turn", async () => {
    const toolUse: ContentBlock = {
      type: "tool_use",
      id: "tu_1",
      name: "echo",
      input: { x: 1 },
    };
    const firstResponse: CanonicalResponse = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content: [toolUse],
      stopReason: "tool_use",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
    const finalResponse: CanonicalResponse = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "done" }],
      stopReason: "end_turn",
      usage: { inputTokens: 8, outputTokens: 3 },
    };
    const provider = {
      send: vi.fn().mockResolvedValueOnce(firstResponse).mockResolvedValueOnce(finalResponse),
    };
    const registry = makeRegistry([makeEchoTool("echo", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "task_iteration",
      toolContext: { ...baseContext, flow: "task_iteration" },
    });

    expect(provider.send).toHaveBeenCalledTimes(2);
    expect(result.response).toBe(finalResponse);
    expect(result.allContent).toHaveLength(2);
    expect(result.allToolResults).toHaveLength(1);
    expect(result.totalUsage).toEqual({ inputTokens: 18, outputTokens: 8 });

    // Second call should carry the assistant tool_use + tool_result back in.
    const secondCall = provider.send.mock.calls[1][0] as CanonicalRequest;
    expect(secondCall.messages).toHaveLength(3);
    expect(secondCall.messages[1].role).toBe("assistant");
    expect(secondCall.messages[2].role).toBe("user");
  });

  it("stops after maxToolRounds when the model keeps calling tools", async () => {
    const toolUse: ContentBlock = {
      type: "tool_use",
      id: "tu_1",
      name: "echo",
      input: {},
    };
    const loopResponse: CanonicalResponse = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content: [toolUse],
      stopReason: "tool_use",
      usage: { inputTokens: 5, outputTokens: 5 },
    };
    const provider = { send: vi.fn().mockResolvedValue(loopResponse) };
    const registry = makeRegistry([makeEchoTool("echo", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
      maxToolRounds: 3,
    });

    // 3 rounds in the loop + 1 final call = 4 total sends.
    expect(provider.send).toHaveBeenCalledTimes(4);
    expect(result.allToolResults).toHaveLength(3);
    // The cap-hit signal is set so callers can surface a specific WARN.
    expect(result.hitMaxToolRounds).toBe(true);

    // M9.16.1 invariant: the final response's tool_use is not persisted as
    // an orphan — it must be stripped because we never executed it. Strict
    // providers (Anthropic direct) reject orphaned tool_use on replay.
    const storedToolUseIds = result.allContent
      .filter((block) => block.type === "tool_use")
      .map((block) => (block as ToolUseBlock).id);
    const resultIds = result.allToolResults.map(
      (block) => (block as { tool_use_id: string }).tool_use_id,
    );
    for (const id of storedToolUseIds) {
      expect(resultIds).toContain(id);
    }
    expect(storedToolUseIds).toHaveLength(3);
  });

  it("sums cache tokens across every round including the post-cap wrap-up call", async () => {
    const toolUse: ContentBlock = {
      type: "tool_use",
      id: "tu_1",
      name: "echo",
      input: {},
    };
    const loopResponse: CanonicalResponse = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content: [toolUse],
      stopReason: "tool_use",
      usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 10 },
    };
    const provider = { send: vi.fn().mockResolvedValue(loopResponse) };
    const registry = makeRegistry([makeEchoTool("echo", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
      maxToolRounds: 3,
    });

    // 3 in-loop rounds + 1 wrap-up call. The wrap-up call used to contribute
    // only input/output, dropping its cache tokens — so the totals here would
    // have been 300/30 rather than 400/40, undercounting exactly the longest
    // and most expensive turns.
    expect(provider.send).toHaveBeenCalledTimes(4);
    expect(result.totalUsage).toEqual({
      inputTokens: 20,
      outputTokens: 20,
      cacheReadTokens: 400,
      cacheWriteTokens: 40,
    });
  });

  it("leaves cache fields absent when the provider reports no cache usage", async () => {
    const response: CanonicalResponse = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "hi" }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
    const provider = { send: vi.fn().mockResolvedValue(response) };

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: makeRegistry([]),
      flow: "conversation",
      toolContext: baseContext,
    });

    // Absent, not zero: "this provider doesn't report cache usage" has to stay
    // distinguishable from "nothing was cached".
    expect(result.totalUsage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(result.totalUsage.cacheReadTokens).toBeUndefined();
  });

  it("strips unresolved tool_use from the final response but keeps text blocks (M9.16.1)", async () => {
    const toolUse: ContentBlock = {
      type: "tool_use",
      id: "tu_mid",
      name: "echo",
      input: {},
    };
    const midResponse: CanonicalResponse = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content: [toolUse],
      stopReason: "tool_use",
      usage: { inputTokens: 5, outputTokens: 5 },
    };
    // Final response (post-cap) contains BOTH text and a stray tool_use.
    // The tool_use must be stripped; the text must survive.
    const finalResponse: CanonicalResponse = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content: [
        { type: "text", text: "wrapping up" },
        { type: "tool_use", id: "tu_orphan", name: "echo", input: {} },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 5, outputTokens: 5 },
    };
    const provider = {
      send: vi.fn().mockResolvedValueOnce(midResponse).mockResolvedValueOnce(finalResponse),
    };
    const registry = makeRegistry([makeEchoTool("echo", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
      maxToolRounds: 1,
    });

    const persistedToolUseIds = result.allContent
      .filter((block) => block.type === "tool_use")
      .map((block) => (block as ToolUseBlock).id);
    expect(persistedToolUseIds).toEqual(["tu_mid"]);
    expect(persistedToolUseIds).not.toContain("tu_orphan");

    const persistedText = result.allContent.find((block) => block.type === "text");
    expect(persistedText).toEqual({ type: "text", text: "wrapping up" });

    // The returned response should also have the orphan stripped — callers
    // (socket/server.ts) use response.content as a snapshot of the final round.
    expect(result.response.content.some((block) => block.type === "tool_use")).toBe(false);
  });

  it("strips an unexecuted tool_use when the model stops with max_tokens mid-tool-call", async () => {
    // Anthropic can return stop_reason "max_tokens" (the model was cut off
    // mid-tool-call) with a tool_use block still in the content. The
    // dispatcher only executes tools on a "tool_use" stop, so this block is
    // never run, and persisting it would leave an orphan tool_use that
    // strict providers reject on replay.
    const provider = { send: vi.fn() };
    provider.send
      .mockResolvedValueOnce(cutOffResponse())
      .mockResolvedValueOnce(explanationResponse());
    const registry = makeRegistry([makeEchoTool("file_write", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
    });

    expect(result.allToolResults).toEqual([]);
    expect(result.response.content.some((block) => block.type === "tool_use")).toBe(false);
    expect(result.allContent.some((block) => block.type === "tool_use")).toBe(false);
  });

  it("asks the model to explain a cut-off tool call, and ends the turn with its explanation", async () => {
    // Zee's turns on a client site build, 2026-10-31: a whole-file rewrite was cut off
    // twice, silently, until the user asked "Is that done now?".
    const provider = { send: vi.fn() };
    provider.send
      .mockResolvedValueOnce(cutOffResponse())
      .mockResolvedValueOnce(explanationResponse());
    const registry = makeRegistry([makeEchoTool("file_write", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
    });

    expect(provider.send).toHaveBeenCalledTimes(2);
    const followUp = provider.send.mock.calls[1][0] as CanonicalRequest;
    const sent = followUp.messages.slice(-2);
    expect(sent[0]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "I'll write it now." }],
    });
    expect(sent[1].role).toBe("user");
    expect(sent[1].content).toContain("max_tokens 1024");
    expect(sent[1].content).toContain("`file_write`");
    expect(sent[1].content).toContain("NOT run");

    expect(result.allContent).toEqual([
      { type: "text", text: "I'll write it now." },
      { type: "text", text: EXPLANATION },
    ]);
    expect(result.response.stopReason).toBe("end_turn");
    expect(result.cutOffToolCalls).toEqual(["file_write"]);
    expect(result.totalUsage.outputTokens).toBe(1024 + 40);
  });

  it("asks for an explanation when the reply ran out before any tool call, and keeps the follow-up's thinking minimal", async () => {
    // Coop test, 2026-10-31: with max_tokens 2048, Haiku spent the whole
    // budget thinking before its first file_write, and the turn just ended.
    const provider = { send: vi.fn() };
    provider.send
      .mockResolvedValueOnce({ ...cutOffResponse(), content: [] })
      .mockResolvedValueOnce(explanationResponse());
    const registry = makeRegistry([makeEchoTool("file_write", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
    });

    expect(provider.send).toHaveBeenCalledTimes(2);
    const followUp = provider.send.mock.calls[1][0] as CanonicalRequest;
    expect(followUp.thinking).toBe("minimal");
    const sent = followUp.messages.slice(-2);
    expect(sent[0]).toEqual({ role: "assistant", content: [{ type: "text", text: "…" }] });
    expect(sent[1].content).toContain("before you finished it");
    expect(result.allContent).toEqual([{ type: "text", text: EXPLANATION }]);
    expect(result.cutOffToolCalls).toEqual([]);
  });

  it("asks for an explanation when a text answer is cut off mid-sentence", async () => {
    const provider = { send: vi.fn() };
    provider.send
      .mockResolvedValueOnce({
        ...cutOffResponse(),
        content: [{ type: "text", text: "The three main" }],
      })
      .mockResolvedValueOnce(explanationResponse());
    const registry = makeRegistry([]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
    });

    expect(result.allContent).toEqual([
      { type: "text", text: "The three main" },
      { type: "text", text: EXPLANATION },
    ]);
  });

  it("uses a fixed explanation when the follow-up call fails", async () => {
    const provider = { send: vi.fn() };
    provider.send
      .mockResolvedValueOnce(cutOffResponse())
      .mockRejectedValueOnce(new Error("overloaded"));
    const registry = makeRegistry([makeEchoTool("file_write", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
    });

    const last = result.allContent[result.allContent.length - 1];
    expect(last.type).toBe("text");
    expect(last.type === "text" && last.text).toContain("Something went wrong");
    expect(last.type === "text" && last.text).toContain("`file_write`");
    expect(result.response.stopReason).toBe("max_tokens");
    expect(result.cutOffToolCalls).toEqual(["file_write"]);
  });

  it("strips a tool call from the follow-up and falls back when it leaves no text", async () => {
    const provider = { send: vi.fn() };
    provider.send.mockResolvedValueOnce(cutOffResponse()).mockResolvedValueOnce({
      ...explanationResponse(),
      content: [{ type: "tool_use", id: "tu_again", name: "file_write", input: {} }],
      stopReason: "tool_use",
    });
    const handler = vi.fn();
    const tool = { ...makeEchoTool("file_write", { ok: true }), handler };
    const registry = makeRegistry([tool]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
    });

    expect(handler).not.toHaveBeenCalled();
    expect(result.allContent.some((block) => block.type === "tool_use")).toBe(false);
    const last = result.allContent[result.allContent.length - 1];
    expect(last.type === "text" && last.text).toContain("Something went wrong");
    expect(result.response.stopReason).toBe("max_tokens");
    expect(result.totalUsage.outputTokens).toBe(1024 + 40);
  });

  it("doesn't ask for an explanation when a tool_use is stripped for another reason", async () => {
    const provider = {
      send: vi.fn().mockResolvedValue({ ...cutOffResponse(), stopReason: "stop_sequence" }),
    };
    const registry = makeRegistry([makeEchoTool("file_write", { ok: true })]);

    const result = await dispatchWithToolLoop(baseRequest, provider, {
      toolRegistry: registry,
      flow: "conversation",
      toolContext: baseContext,
    });

    expect(provider.send).toHaveBeenCalledTimes(1);
    expect(result.allContent).toEqual([{ type: "text", text: "I'll write it now." }]);
    expect(result.cutOffToolCalls).toBeUndefined();
  });
});

/** Every tool in the registry, as the set a request offered. */
function allRegistered(registry: ToolRegistry): ReadonlySet<string> {
  return new Set(registry.listAll().map((tool) => tool.name));
}

describe("executeTools", () => {
  it("refuses a registered tool the request didn't offer, without running it", async () => {
    const handlerSpy = vi.fn().mockResolvedValue({ success: true, content: "ran" });
    const registry = makeRegistry([{ ...makeEchoTool("disabled", "ran"), handler: handlerSpy }]);
    const blocks: ToolUseBlock[] = [{ type: "tool_use", id: "a", name: "disabled", input: {} }];

    const results = await executeTools(
      blocks,
      { toolRegistry: registry, flow: "conversation", toolContext: baseContext },
      new Set(),
    );

    expect(results[0].is_error).toBe(true);
    expect(handlerSpy).not.toHaveBeenCalled();
  });
  it("returns is_error results for unknown tools without aborting the batch", async () => {
    const registry = makeRegistry([makeEchoTool("known", { value: 42 })]);
    const blocks: ToolUseBlock[] = [
      { type: "tool_use", id: "a", name: "unknown", input: {} },
      { type: "tool_use", id: "b", name: "known", input: {} },
    ];

    const results = await executeTools(
      blocks,
      {
        toolRegistry: registry,
        flow: "conversation",
        toolContext: baseContext,
      },
      allRegistered(registry),
    );

    expect(results).toHaveLength(2);
    expect(results[0].is_error).toBe(true);
    expect(results[0].tool_use_id).toBe("a");
    expect(results[1].is_error).toBe(false);
    expect(results[1].tool_use_id).toBe("b");
    expect(JSON.parse(results[1].content as string)).toEqual({ value: 42 });
  });

  it("wraps thrown handler errors as is_error results", async () => {
    const registry = makeRegistry([makeEchoTool("kaboom", null, true)]);
    const blocks: ToolUseBlock[] = [{ type: "tool_use", id: "a", name: "kaboom", input: {} }];

    const results = await executeTools(
      blocks,
      {
        toolRegistry: registry,
        flow: "conversation",
        toolContext: baseContext,
      },
      allRegistered(registry),
    );

    expect(results).toHaveLength(1);
    expect(results[0].is_error).toBe(true);
    expect(JSON.parse(results[0].content as string)).toEqual({ error: "boom" });
  });

  it("serializes the error (not undefined content) for a failed result", async () => {
    // Mirrors cron_show's not-found / ownership-denied shape: success=false
    // with `content: undefined`. Without the guard, JSON.stringify(undefined)
    // yields undefined and the tool_result block crashes the Anthropic mapper
    // on the next tool-loop round.
    const failing: Tool = {
      ...makeEchoTool("cron_show", null),
      async handler() {
        return {
          success: false,
          content: undefined as never,
          error: { code: "CRON_NOT_FOUND", message: 'Cron "abc" not found.' },
        };
      },
    };
    const registry = makeRegistry([failing]);
    const blocks: ToolUseBlock[] = [{ type: "tool_use", id: "a", name: "cron_show", input: {} }];

    const results = await executeTools(
      blocks,
      {
        toolRegistry: registry,
        flow: "conversation",
        toolContext: baseContext,
      },
      allRegistered(registry),
    );

    expect(results).toHaveLength(1);
    expect(results[0].is_error).toBe(true);
    // Content must be a non-undefined string carrying the error detail.
    expect(typeof results[0].content).toBe("string");
    expect(JSON.parse(results[0].content as string)).toEqual({
      code: "CRON_NOT_FOUND",
      message: 'Cron "abc" not found.',
    });
  });

  it("never emits undefined content even when a failed result has no error", async () => {
    const failing: Tool = {
      ...makeEchoTool("broken", null),
      async handler() {
        return { success: false, content: undefined as never };
      },
    };
    const registry = makeRegistry([failing]);
    const blocks: ToolUseBlock[] = [{ type: "tool_use", id: "a", name: "broken", input: {} }];

    const results = await executeTools(
      blocks,
      {
        toolRegistry: registry,
        flow: "conversation",
        toolContext: baseContext,
      },
      allRegistered(registry),
    );

    expect(results[0].is_error).toBe(true);
    expect(typeof results[0].content).toBe("string");
    expect(JSON.parse(results[0].content as string)).toHaveProperty("message");
  });

  it("adopts a tool's contentBlocks as the tool_result content array", async () => {
    const imageTool: Tool = {
      ...makeEchoTool("look", null),
      async handler() {
        return {
          success: true,
          content: { path: "/tmp/x.png" },
          contentBlocks: [
            { type: "text", text: '{"path":"/tmp/x.png"}' },
            { type: "image", media_type: "image/png", data: "iVBORw0KGgo=" },
          ],
        };
      },
    };
    const registry = makeRegistry([imageTool]);
    const blocks: ToolUseBlock[] = [{ type: "tool_use", id: "a", name: "look", input: {} }];

    const results = await executeTools(
      blocks,
      {
        toolRegistry: registry,
        flow: "conversation",
        toolContext: baseContext,
      },
      allRegistered(registry),
    );

    expect(results[0].is_error).toBe(false);
    expect(results[0].content).toEqual([
      { type: "text", text: '{"path":"/tmp/x.png"}' },
      { type: "image", media_type: "image/png", data: "iVBORw0KGgo=" },
    ]);
  });

  it("falls back to the stringified content when contentBlocks is empty", async () => {
    const tool: Tool = {
      ...makeEchoTool("empty_blocks", null),
      async handler() {
        return { success: true, content: { ok: true }, contentBlocks: [] };
      },
    };
    const registry = makeRegistry([tool]);
    const blocks: ToolUseBlock[] = [{ type: "tool_use", id: "a", name: "empty_blocks", input: {} }];

    const results = await executeTools(
      blocks,
      {
        toolRegistry: registry,
        flow: "conversation",
        toolContext: baseContext,
      },
      allRegistered(registry),
    );

    expect(results[0].content).toBe('{"ok":true}');
  });

  it("passes the toolContext through to handlers", async () => {
    const handlerSpy = vi.fn().mockResolvedValue({ success: true, content: "ok" });
    const tool: Tool = {
      ...makeEchoTool("spy", "ok"),
      handler: handlerSpy,
    };
    const registry = makeRegistry([tool]);
    const blocks: ToolUseBlock[] = [{ type: "tool_use", id: "a", name: "spy", input: { k: "v" } }];

    await executeTools(
      blocks,
      {
        toolRegistry: registry,
        flow: "handler",
        toolContext: { env: "development", flow: "handler" },
      },
      allRegistered(registry),
    );

    expect(handlerSpy).toHaveBeenCalledWith({ k: "v" }, { env: "development", flow: "handler" });
  });
});

describe("dispatchWithToolLoop progress", () => {
  // The loop runs only tools its request offered.
  const echoRequest: CanonicalRequest = {
    ...baseRequest,
    tools: [{ name: "echo", description: "echo", input_schema: { type: "object" } }],
  };

  function toolRoundResponse(text: string | null, toolUses: ToolUseBlock[]): CanonicalResponse {
    const content: ContentBlock[] = text ? [{ type: "text", text }, ...toolUses] : [...toolUses];
    return {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      content,
      stopReason: "tool_use",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }

  const finalResponse: CanonicalResponse = {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    content: [{ type: "text", text: "all done" }],
    stopReason: "end_turn",
    usage: { inputTokens: 1, outputTokens: 1 },
  };

  it("reports narration and each tool's start and end, tagged with its round", async () => {
    const provider = {
      send: vi
        .fn()
        .mockResolvedValueOnce(
          toolRoundResponse("Checking the logs first.", [
            { type: "tool_use", id: "tu_1", name: "echo", input: { cmd: "tail" } },
            { type: "tool_use", id: "tu_2", name: "missing", input: {} },
          ]),
        )
        .mockResolvedValueOnce(
          toolRoundResponse(null, [{ type: "tool_use", id: "tu_3", name: "echo", input: {} }]),
        )
        .mockResolvedValueOnce(finalResponse),
    };
    const events: DispatchProgressEvent[] = [];

    await dispatchWithToolLoop(echoRequest, provider, {
      toolRegistry: makeRegistry([makeEchoTool("echo", "ok")]),
      flow: "conversation",
      toolContext: baseContext,
      onProgress: (event) => events.push(event),
    });

    const summary = events.map((event) =>
      event.kind === "assistant_text"
        ? `${event.round}:text:${event.text}`
        : event.kind === "tool_start"
          ? `${event.round}:start:${event.name}:${JSON.stringify(event.input)}`
          : `${event.round}:end:${event.name}:${event.isError ? "error" : "ok"}`,
    );
    expect(summary).toEqual([
      "1:text:Checking the logs first.",
      '1:start:echo:{"cmd":"tail"}',
      "1:end:echo:ok",
      "1:start:missing:{}",
      "1:end:missing:error",
      // Round 2 had no narration, so no assistant_text event.
      "2:start:echo:{}",
      "2:end:echo:ok",
      // The final answer arrives as the result, not as progress.
    ]);
    for (const event of events) {
      if (event.kind === "tool_end") expect(event.elapsedMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("completes the turn even when the progress hook throws", async () => {
    const provider = {
      send: vi
        .fn()
        .mockResolvedValueOnce(
          toolRoundResponse("Working on it.", [
            { type: "tool_use", id: "tu_1", name: "echo", input: {} },
          ]),
        )
        .mockResolvedValueOnce(finalResponse),
    };

    const result = await dispatchWithToolLoop(echoRequest, provider, {
      toolRegistry: makeRegistry([makeEchoTool("echo", "ok")]),
      flow: "conversation",
      toolContext: baseContext,
      onProgress: () => {
        throw new Error("socket closed");
      },
    });

    expect(result.response).toBe(finalResponse);
    expect(result.allToolResults).toEqual([
      expect.objectContaining({ type: "tool_result", tool_use_id: "tu_1", is_error: false }),
    ]);
  });
});

describe("executeTools redacts known secrets", () => {
  const label = "providers.anthropic.api_key";
  const fakeKey = "sk-ant-fake-redaction-test";

  it("replaces a known secret in a text result and in rich content blocks", async () => {
    toolResultRedactor.add(label, fakeKey);
    const richTool: Tool = {
      ...makeEchoTool("rich", null),
      async handler() {
        return {
          success: true,
          content: null,
          contentBlocks: [{ type: "text", text: `key is ${fakeKey}` }],
        };
      },
    };
    const registry = makeRegistry([
      makeEchoTool("plain", { stdout: `api_key = "${fakeKey}"` }),
      richTool,
    ]);
    const blocks: ToolUseBlock[] = [
      { type: "tool_use", id: "a", name: "plain", input: {} },
      { type: "tool_use", id: "b", name: "rich", input: {} },
    ];

    try {
      const results = await executeTools(
        blocks,
        { toolRegistry: registry, flow: "conversation", toolContext: baseContext },
        allRegistered(registry),
      );

      expect(JSON.parse(results[0].content as string)).toEqual({
        stdout: `api_key = "[redacted secret: ${label}]"`,
      });
      expect(results[1].content).toEqual([
        { type: "text", text: `key is [redacted secret: ${label}]` },
      ]);
    } finally {
      toolResultRedactor.remove(label);
    }
  });

  it("redacts a known secret from a thrown handler's message", async () => {
    toolResultRedactor.add(label, fakeKey);
    const throwing: Tool = {
      ...makeEchoTool("leaky", null),
      async handler() {
        throw new Error(`request failed with key ${fakeKey}`);
      },
    };
    const registry = makeRegistry([throwing]);

    try {
      const results = await executeTools(
        [{ type: "tool_use", id: "a", name: "leaky", input: {} }],
        { toolRegistry: registry, flow: "conversation", toolContext: baseContext },
        allRegistered(registry),
      );

      expect(results[0].content).not.toContain(fakeKey);
      expect(results[0].content).toContain(`[redacted secret: ${label}]`);
    } finally {
      toolResultRedactor.remove(label);
    }
  });

  it("refreshes the secrets it holds before running a batch, so a newly stored one is caught", async () => {
    const newSecret = "fake-set-while-running-0123";
    toolResultRedactor.setRefresher(async () => {
      toolResultRedactor.add("set_while_running", newSecret);
    });
    const registry = makeRegistry([makeEchoTool("plain", { stdout: newSecret })]);

    try {
      const results = await executeTools(
        [{ type: "tool_use", id: "a", name: "plain", input: {} }],
        { toolRegistry: registry, flow: "conversation", toolContext: baseContext },
        allRegistered(registry),
      );

      expect(results[0].content).not.toContain(newSecret);
      expect(results[0].content).toContain("[redacted secret: set_while_running]");
    } finally {
      toolResultRedactor.setRefresher(async () => {});
      toolResultRedactor.remove("set_while_running");
    }
  });
});
