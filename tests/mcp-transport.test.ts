import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createMcpClient,
  extractSseDataPayloads,
  extractRpcMessage,
  McpTransportError,
} from "../src/mcp/transport.js";

// ── SSE response helper ───────────────────────────────────────────

function sse(obj: unknown, status = 200): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(obj)}\n\n`, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

/**
 * A fetch mock that completes the initialize/initialized handshake, then
 * delegates the method under test to `onMethod`. Lets each test focus on one
 * RPC's behaviour without re-stubbing the handshake every time.
 */
function stubFetch(
  onMethod: (
    method: string,
    id: number | undefined,
    signal: AbortSignal | undefined,
  ) => Response | Promise<Response>,
) {
  const mock = vi.fn(async (unusedUrl: unknown, init: { body: string; signal?: AbortSignal }) => {
    const body = JSON.parse(init.body) as { method: string; id?: number };
    if (body.method === "initialize") {
      return sse({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } });
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    return onMethod(body.method, body.id, init.signal);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

function makeClient() {
  return createMcpClient({ url: "https://example.com/mcp", requestTimeoutMs: 1000 });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Pure SSE parsing ──────────────────────────────────────────────

describe("extractSseDataPayloads", () => {
  it("pulls a single data payload from one frame", () => {
    expect(extractSseDataPayloads('event: message\ndata: {"a":1}\n\n')).toEqual(['{"a":1}']);
  });

  it("concatenates multiple data lines within a frame", () => {
    expect(extractSseDataPayloads("data: line1\ndata: line2\n\n")).toEqual(["line1\nline2"]);
  });

  it("tolerates CRLF line endings", () => {
    expect(extractSseDataPayloads('event: message\r\ndata: {"a":1}\r\n\r\n')).toEqual(['{"a":1}']);
  });
});

describe("extractRpcMessage", () => {
  it("matches the message with the requested id", () => {
    const body =
      "data: " + JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } }) + "\n\n";
    const msg = extractRpcMessage(body, "text/event-stream", 7);
    expect(msg.result).toEqual({ ok: true });
  });

  it("throws a protocol error when no message matches and there are several", () => {
    const body =
      "data: " +
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) +
      "\n\ndata: " +
      JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} }) +
      "\n\n";
    expect(() => extractRpcMessage(body, "text/event-stream", 9)).toThrow(McpTransportError);
  });

  it("throws a protocol error on non-JSON data", () => {
    expect(() => extractRpcMessage("data: not json\n\n", "text/event-stream", 1)).toThrow(
      /not valid JSON/,
    );
  });
});

// ── Client handshake + calls ──────────────────────────────────────

describe("McpClient.discover", () => {
  it("returns the server's advertised tools", async () => {
    stubFetch((unusedMethod, id) =>
      sse({
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "search",
              description: "Search things",
              inputSchema: {
                type: "object",
                properties: { q: { type: "string" } },
                required: ["q"],
              },
            },
          ],
        },
      }),
    );
    const tools = await makeClient().discover();
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: "search", description: "Search things" });
    expect(tools[0].inputSchema).toMatchObject({ type: "object" });
  });

  it("substitutes an empty object schema when inputSchema is missing", async () => {
    stubFetch((unusedMethod, id) =>
      sse({ jsonrpc: "2.0", id, result: { tools: [{ name: "bare" }] } }),
    );
    const tools = await makeClient().discover();
    expect(tools[0].inputSchema).toEqual({ type: "object", properties: {} });
  });
});

describe("McpClient.callTool", () => {
  it("returns the call result content", async () => {
    stubFetch((unusedMethod, id) =>
      sse({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "hello" }] } }),
    );
    const result = await makeClient().callTool("search", { q: "x" });
    expect(result.content).toEqual([{ type: "text", text: "hello" }]);
  });

  it("preserves isError on a tool-level failure", async () => {
    stubFetch((unusedMethod, id) =>
      sse({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "nope" }], isError: true },
      }),
    );
    const result = await makeClient().callTool("search", {});
    expect(result.isError).toBe(true);
  });
});

// ── Error mapping ─────────────────────────────────────────────────

describe("McpClient error mapping", () => {
  it("maps an aborted request to a timeout", async () => {
    stubFetch(() => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    });
    await expect(makeClient().callTool("x", {})).rejects.toMatchObject({ kind: "timeout" });
  });

  it("times out a response whose headers arrive but whose body never finishes", async () => {
    stubFetch((unusedMethod, unusedId, signal) => {
      // Headers now; the body stays open until the request is aborted.
      const stalledBody = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            controller.error(err);
          });
        },
      });
      return new Response(stalledBody, { headers: { "content-type": "application/json" } });
    });
    const client = createMcpClient({ url: "https://example.com/mcp", requestTimeoutMs: 50 });

    const started = Date.now();
    await expect(client.callTool("x", {})).rejects.toMatchObject({ kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("refuses a response body over the size limit", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    stubFetch(() => {
      let sent = 0;
      const endlessBody = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent++;
          controller.enqueue(chunk);
          if (sent > 64) controller.close();
        },
      });
      return new Response(endlessBody, { headers: { "content-type": "application/json" } });
    });

    await expect(makeClient().callTool("x", {})).rejects.toMatchObject({
      kind: "protocol",
      message: expect.stringMatching(/larger than/),
    });
  });

  it("maps a fetch rejection to a network error", async () => {
    stubFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    await expect(makeClient().callTool("x", {})).rejects.toMatchObject({ kind: "network" });
  });

  it("maps a 500 response to an http error", async () => {
    stubFetch(() => new Response("boom", { status: 500 }));
    await expect(makeClient().callTool("x", {})).rejects.toMatchObject({
      kind: "http",
      httpStatus: 500,
    });
  });

  it("maps a JSON-RPC error to an rpc error carrying the code", async () => {
    stubFetch((unusedMethod, id) =>
      sse({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } }),
    );
    await expect(makeClient().callTool("x", {})).rejects.toMatchObject({
      kind: "rpc",
      rpcCode: -32601,
    });
  });

  it("maps malformed SSE to a protocol error", async () => {
    stubFetch(
      () =>
        new Response("data: {not json}\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    await expect(makeClient().callTool("x", {})).rejects.toMatchObject({ kind: "protocol" });
  });
});
