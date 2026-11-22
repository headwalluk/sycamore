import { describe, it, expect, vi } from "vitest";
import { sanitizeMcpToolName, wrapMcpTool } from "../src/mcp/tool-wrapper.js";
import { MCP_UNTRUSTED_FRAGMENT } from "../src/mcp/safety-fragment.js";
import { McpTransportError, type McpClient, type McpToolDescriptor } from "../src/mcp/transport.js";
import type { ToolContext } from "../src/tools/types.js";

const CTX: ToolContext = { env: "test", flow: "conversation" };

function fakeClient(overrides: Partial<McpClient> = {}): McpClient {
  return {
    discover: async () => [],
    callTool: async () => ({ content: [] }),
    ...overrides,
  };
}

const DESCRIPTOR: McpToolDescriptor = {
  name: "search_companies",
  description: "Search for companies",
  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
};

function wrap(opts: {
  client?: McpClient;
  online?: boolean;
  descriptor?: McpToolDescriptor;
  serverName?: string;
}) {
  return wrapMcpTool({
    serverName: opts.serverName ?? "larkspur",
    descriptor: opts.descriptor ?? DESCRIPTOR,
    client: opts.client ?? fakeClient(),
    isServerOnline: () => opts.online ?? true,
    timeoutSeconds: 30,
  });
}

// ── Name sanitising ───────────────────────────────────────────────

describe("sanitizeMcpToolName", () => {
  it("namespaces with the server prefix and lowercases", () => {
    expect(sanitizeMcpToolName("Larkspur", "Search_Companies")).toBe("larkspur_search_companies");
  });

  it("replaces disallowed characters and collapses runs", () => {
    expect(sanitizeMcpToolName("srv", "do/it now!")).toBe("srv_do_it_now_");
  });

  it("truncates to 64 chars with a hash suffix", () => {
    const long = "x".repeat(100);
    const name = sanitizeMcpToolName("srv", long);
    expect(name.length).toBe(64);
    expect(/^[a-zA-Z0-9_-]{1,64}$/.test(name)).toBe(true);
  });

  it("produces a name that passes Anthropic's pattern", () => {
    const name = sanitizeMcpToolName("larkspur", "discover_companies_near");
    expect(/^[a-zA-Z0-9_-]{1,64}$/.test(name)).toBe(true);
  });
});

// ── Wrapping ──────────────────────────────────────────────────────

describe("wrapMcpTool metadata", () => {
  it("bakes the untrusted-data fragment into the description", () => {
    const tool = wrap({});
    expect(tool.description).toContain("Search for companies");
    expect(tool.description).toContain(MCP_UNTRUSTED_FRAGMENT);
  });

  it("carries the server's input schema and marks itself non-exposable", () => {
    const tool = wrap({});
    expect(tool.name).toBe("larkspur_search_companies");
    expect(tool.input_schema).toMatchObject({ type: "object" });
    expect(tool.mcp_exposable).toBe(false);
    expect(tool.category).toBe("web");
  });
});

describe("wrapMcpTool handler", () => {
  it("returns joined text from a successful call", async () => {
    const client = fakeClient({
      callTool: async () => ({ content: [{ type: "text", text: "Acme Ltd" }] }),
    });
    const result = await wrap({ client }).handler({ q: "acme" }, CTX);
    expect(result.success).toBe(true);
    expect(result.content.text).toBe("Acme Ltd");
    // Text-only results don't carry a media contentBlocks array.
    expect(result.contentBlocks).toBeUndefined();
  });

  it("maps image content to an ImageBlock and counts it", async () => {
    const client = fakeClient({
      callTool: async () => ({
        content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      }),
    });
    const result = await wrap({ client }).handler({}, CTX);
    expect(result.contentBlocks).toEqual([
      { type: "image", media_type: "image/png", data: "AAAA" },
    ]);
    expect(result.content.media_blocks).toBe(1);
  });

  it("returns a graceful failure when the server is offline, without calling it", async () => {
    const callTool = vi.fn();
    const client = fakeClient({ callTool });
    const result = await wrap({ client, online: false }).handler({}, CTX);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("MCP_SERVER_UNAVAILABLE");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("maps a transport error to a failing result and never throws", async () => {
    const client = fakeClient({
      callTool: async () => {
        throw new McpTransportError("timeout", "timed out");
      },
    });
    const result = await wrap({ client }).handler({}, CTX);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("MCP_TIMEOUT");
    expect(result.content.is_error).toBe(true);
  });

  it("flags a tool-level isError result as unsuccessful", async () => {
    const client = fakeClient({
      callTool: async () => ({ content: [{ type: "text", text: "bad input" }], isError: true }),
    });
    const result = await wrap({ client }).handler({}, CTX);
    expect(result.success).toBe(false);
    expect(result.content.is_error).toBe(true);
  });
});
