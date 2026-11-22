import { describe, it, expect, vi } from "vitest";
import { buildHandlerRequest } from "../src/handlers/request-builder.js";
import type { HandlerRequestInput } from "../src/handlers/request-builder.js";
import type { MemoryStrategy, MemoryBlock } from "../src/memory/types.js";

function makeMemoryStrategy(blocks: MemoryBlock[]): MemoryStrategy {
  return {
    name: "test",
    description: "test strategy",
    assembleContext: vi.fn().mockResolvedValue(blocks),
    snapshot: vi.fn().mockResolvedValue({ fingerprint: "", takenAt: Date.now() }),
    consolidateConversation: vi.fn().mockResolvedValue(undefined),
    consolidateTask: vi.fn().mockResolvedValue(undefined),
    dream: vi.fn().mockResolvedValue(undefined),
    compressTurn: vi.fn().mockResolvedValue({}),
    dreamRequiresExclusiveLock: vi.fn().mockReturnValue(true),
  };
}

function makeInput(overrides: Partial<HandlerRequestInput> = {}): HandlerRequestInput {
  return {
    userMessage: { role: "user", content: "[Event: high_cpu from monitoring.prometheus]" },
    target: { provider: "anthropic", model: "claude-sonnet-4-6" },
    runbook: {
      path: "/home/test/.sycamore/handlers/high_cpu.md",
      frontmatter: {
        allowed_tools: ["shell_exec", "mail_send"],
        escalate_to: "paul",
      },
      body: "# High CPU handler\n\nCheck the host and notify Paul if it's a real incident.",
    },
    tools: [],
    maxTokens: 4096,
    ...overrides,
  };
}

describe("Flow C request builder", () => {
  it("produces a CanonicalRequest with memory + runbook in system[]", async () => {
    const strategy = makeMemoryStrategy([
      { tier: "soul", content: "I am Coop.", cacheHint: "ephemeral" },
      { tier: "long-term", content: "Paul is the operator.", cacheHint: "ephemeral" },
    ]);

    const result = await buildHandlerRequest(makeInput(), strategy);

    // System blocks: soul + long-term + authoring-guide + runbook body.
    // Authoring guide is the always-on M31.1 block injected after memory
    // and before the runbook.
    expect(result.system).toHaveLength(4);
    expect(result.system[0].text).toBe("I am Coop.");
    expect(result.system[0].cacheControl).toBe("ephemeral");
    expect(result.system[1].text).toBe("Paul is the operator.");
    expect(result.system[2].text).toContain("## Authoring helpers");
    expect(result.system[3].text).toContain("High CPU handler");
    // Runbook block should not have cache control (it can change between dispatches).
    expect(result.system[3].cacheControl).toBeUndefined();
  });

  it("includes only a single user message (no conversation history)", async () => {
    const strategy = makeMemoryStrategy([]);
    const result = await buildHandlerRequest(makeInput(), strategy);

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].role).toBe("user");
    expect(result.messages[0].content).toContain("high_cpu");
  });

  it("passes through target, tools, and generation params", async () => {
    const strategy = makeMemoryStrategy([]);
    const tools = [{ name: "shell_exec", description: "Run a command", input_schema: {} }];
    const input = makeInput({
      tools,
      maxTokens: 2048,
      temperature: 0.3,
      topP: 0.9,
    });

    const result = await buildHandlerRequest(input, strategy);

    expect(result.target).toEqual({ provider: "anthropic", model: "claude-sonnet-4-6" });
    // The builder marks the last tool for ephemeral caching (see
    // markLastToolForCache), so the returned tools array is a fresh
    // copy with the cache hint attached. Assert by shape rather than
    // by reference.
    expect(result.tools).toHaveLength(tools.length);
    expect(result.tools[result.tools.length - 1]).toMatchObject({
      ...tools[tools.length - 1],
      cacheControl: "ephemeral",
    });
    expect(result.maxTokens).toBe(2048);
    expect(result.temperature).toBe(0.3);
    expect(result.topP).toBe(0.9);
  });

  it("calls assembleContext with flow=handler", async () => {
    const strategy = makeMemoryStrategy([]);
    await buildHandlerRequest(makeInput(), strategy);

    expect(strategy.assembleContext).toHaveBeenCalledWith({ flow: "handler" });
  });

  it("omits the runbook system block when the body is empty", async () => {
    const strategy = makeMemoryStrategy([
      { tier: "soul", content: "I am Coop.", cacheHint: "ephemeral" },
    ]);
    const input = makeInput({
      runbook: { path: "/handlers/empty.md", frontmatter: {}, body: "" },
    });

    const result = await buildHandlerRequest(input, strategy);

    // Memory block + authoring guide (M31.1 always-on). No runbook
    // block because the body is empty.
    expect(result.system).toHaveLength(2);
    expect(result.system[0].text).toBe("I am Coop.");
    expect(result.system[1].text).toContain("## Authoring helpers");
  });

  it("works with no memory blocks and a runbook", async () => {
    const strategy = makeMemoryStrategy([]);
    const result = await buildHandlerRequest(makeInput(), strategy);

    // Authoring guide (M31.1) + runbook. No memory block.
    expect(result.system).toHaveLength(2);
    expect(result.system[0].text).toContain("## Authoring helpers");
    expect(result.system[1].text).toContain("High CPU handler");
  });

  it("handles event trigger with metadata in the user message", async () => {
    const strategy = makeMemoryStrategy([]);
    const input = makeInput({
      userMessage: {
        role: "user",
        content:
          '[Event: high_cpu from monitoring.prometheus]\n\nMetadata:\n{"host":"web-01","value":0.97}',
      },
    });

    const result = await buildHandlerRequest(input, strategy);
    expect(result.messages[0].content).toContain("web-01");
    expect(result.messages[0].content).toContain("0.97");
  });
});
