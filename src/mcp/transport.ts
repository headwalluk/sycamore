/**
 * MCP streamable-http transport — the wire protocol, nothing else.
 *
 * Speaks JSON-RPC 2.0 over HTTP POST to a remote MCP server's single endpoint
 * URL, per the Streamable HTTP transport of MCP protocol revision 2025-06-18.
 * Responses arrive as Server-Sent Events (`text/event-stream`); this module
 * parses the `data:` frames back into JSON-RPC.
 *
 * Stateless by design: the servers we target this slice issue no
 * `Mcp-Session-Id`, and `tools/list` / `tools/call` work without one, so every
 * call is an independent POST. If a server ever DOES return a session id on
 * `initialize`, we capture and echo it on subsequent calls (cheap
 * forward-compat) but never require it.
 *
 * Knows nothing about the Sycamore tool registry or the `Tool` interface — see
 * `tool-wrapper.ts` for the bridge. All failures surface as `McpTransportError`
 * with a `kind` the caller can branch on; this module never throws raw fetch
 * errors.
 */

import { log } from "../lib/log.js";

/** MCP protocol revision we advertise on `initialize`. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";

/** Identifies Sycamore to remote servers in the `initialize` handshake. */
export const MCP_CLIENT_INFO = { name: "sycamore", version: "0.1.0" } as const;

// ── Public result shapes ──────────────────────────────────────────

/** A tool as advertised by a server's `tools/list`. `inputSchema` is JSON Schema. */
export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** One item in a `tools/call` result `content` array. */
export interface McpContentItem {
  type: string;
  /** Present on `type: "text"`. */
  text?: string;
  /** Base64-encoded bytes, present on `type: "image"`. */
  data?: string;
  /** MIME type, present on `type: "image"`. */
  mimeType?: string;
}

/** The result of a `tools/call`. */
export interface McpCallResult {
  content: McpContentItem[];
  isError?: boolean;
}

// ── Errors ────────────────────────────────────────────────────────

export type McpTransportErrorKind = "network" | "timeout" | "http" | "protocol" | "rpc";

/** Every transport failure is one of these — the caller maps `kind` to a tool error code. */
export class McpTransportError extends Error {
  readonly kind: McpTransportErrorKind;
  readonly rpcCode: number | undefined;
  readonly httpStatus: number | undefined;

  constructor(
    kind: McpTransportErrorKind,
    message: string,
    opts?: { rpcCode?: number; httpStatus?: number; cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "McpTransportError";
    this.kind = kind;
    this.rpcCode = opts?.rpcCode;
    this.httpStatus = opts?.httpStatus;
  }
}

// ── Client ────────────────────────────────────────────────────────

export interface McpClient {
  /** Handshake then return the server's advertised tools. */
  discover(): Promise<McpToolDescriptor[]>;
  /** Invoke a tool by its server-side (un-namespaced) name. */
  callTool(name: string, args: unknown): Promise<McpCallResult>;
}

export interface CreateMcpClientOptions {
  url: string;
  requestTimeoutMs: number;
  protocolVersion?: string;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const HEADER_SESSION_ID = "mcp-session-id";

/**
 * Largest MCP response body read, in bytes. A tool result is JSON text; far
 * past this is a misbehaving server, and buffering it all would hold the
 * daemon's memory hostage.
 */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** A response and its whole body, read under the request's deadline. */
interface Exchange {
  res: Response;
  raw: string;
}

/**
 * Read a response body as text, refusing past `maxBytes`. Reading goes
 * through the stream, so the request's abort signal can end a body that
 * stalls or never finishes.
 */
async function readBodyCapped(res: Response, maxBytes: number): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytesRead = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytesRead += value.byteLength;
    if (bytesRead > maxBytes) {
      await reader.cancel();
      throw new McpTransportError(
        "protocol",
        `MCP response was larger than ${maxBytes} bytes; refusing to read the rest`,
      );
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

export function createMcpClient(opts: CreateMcpClientOptions): McpClient {
  const protocolVersion = opts.protocolVersion ?? MCP_PROTOCOL_VERSION;
  let nextId = 1;
  // Forward-compat only; the stateless servers we target leave this undefined.
  let sessionId: string | undefined;

  function buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocolVersion,
    };
    if (sessionId !== undefined) {
      headers["Mcp-Session-Id"] = sessionId;
    }
    return headers;
  }

  /**
   * POST a JSON-RPC message and read the whole reply, all under one
   * deadline. The deadline used to end when headers arrived, so a server
   * that sent headers and then stalled held the call (and MCP discovery at
   * startup) open indefinitely. An error status's body is discarded, not
   * read.
   */
  async function exchange(body: unknown): Promise<Exchange> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.requestTimeoutMs);
    try {
      const res = await fetch(opts.url, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        await res.body?.cancel();
        return { res, raw: "" };
      }
      const raw = await readBodyCapped(res, MAX_RESPONSE_BYTES);
      return { res, raw };
    } catch (err) {
      if (err instanceof McpTransportError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        throw new McpTransportError(
          "timeout",
          `MCP request timed out after ${opts.requestTimeoutMs}ms (${opts.url})`,
          { cause: err },
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new McpTransportError("network", `MCP request failed: ${message} (${opts.url})`, {
        cause: err,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Send a JSON-RPC request (has an id) and return its `result`. */
  async function rpcRequest(method: string, params: unknown): Promise<unknown> {
    const id = nextId++;
    const { res, raw } = await exchange({ jsonrpc: "2.0", id, method, params });

    captureSessionId(res);
    if (!res.ok) {
      throw new McpTransportError("http", `MCP server returned HTTP ${res.status} for ${method}`, {
        httpStatus: res.status,
      });
    }

    const message = extractRpcMessage(raw, res.headers.get("content-type"), id);

    if (message.error) {
      throw new McpTransportError(
        "rpc",
        `MCP ${method} failed: ${message.error.message} (code ${message.error.code})`,
        { rpcCode: message.error.code },
      );
    }
    if (!("result" in message)) {
      throw new McpTransportError("protocol", `MCP ${method} response had no result`);
    }
    return message.result;
  }

  /** Send a JSON-RPC notification (no id, no response body expected). */
  async function rpcNotify(method: string, params: unknown): Promise<void> {
    // exchange() has already drained the body, so the socket is free.
    const { res } = await exchange({ jsonrpc: "2.0", method, params });
    captureSessionId(res);
    if (!res.ok) {
      throw new McpTransportError(
        "http",
        `MCP server returned HTTP ${res.status} for notification ${method}`,
        { httpStatus: res.status },
      );
    }
  }

  function captureSessionId(res: Response): void {
    const id = res.headers.get(HEADER_SESSION_ID);
    if (id && id !== sessionId) {
      sessionId = id;
      log.debug("mcp: captured session id", { url: opts.url });
    }
  }

  async function handshake(): Promise<void> {
    await rpcRequest("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: MCP_CLIENT_INFO,
    });
    await rpcNotify("notifications/initialized", undefined);
  }

  return {
    async discover(): Promise<McpToolDescriptor[]> {
      await handshake();
      const result = await rpcRequest("tools/list", {});
      return parseToolsList(result);
    },

    async callTool(name: string, args: unknown): Promise<McpCallResult> {
      const result = await rpcRequest("tools/call", { name, arguments: args ?? {} });
      return parseCallResult(result);
    },
  };
}

// ── Parsing helpers (exported for unit tests) ─────────────────────

/**
 * Extract the JSON-RPC message matching `id` from a response body. Handles
 * both `text/event-stream` (SSE frames) and plain `application/json`.
 */
export function extractRpcMessage(
  body: string,
  contentType: string | null,
  id: number | string,
): JsonRpcResponse {
  const messages = parseRpcMessages(body, contentType);
  const match = messages.find((m) => m.id === id);
  if (match) return match;
  // Some servers omit/renumber ids on a single-response stream; fall back to
  // the sole message when there's exactly one.
  if (messages.length === 1) return messages[0];
  throw new McpTransportError(
    "protocol",
    `MCP response contained no JSON-RPC message with id ${id} (found ${messages.length})`,
  );
}

/** Parse every JSON-RPC message out of a response body. */
function parseRpcMessages(body: string, contentType: string | null): JsonRpcResponse[] {
  const isSse = (contentType ?? "").includes("text/event-stream");
  const payloads = isSse ? extractSseDataPayloads(body) : [body.trim()];

  const messages: JsonRpcResponse[] = [];
  for (const payload of payloads) {
    if (payload.length === 0) continue;
    try {
      messages.push(JSON.parse(payload) as JsonRpcResponse);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new McpTransportError("protocol", `MCP response was not valid JSON: ${message}`);
    }
  }
  if (messages.length === 0) {
    throw new McpTransportError("protocol", "MCP response contained no JSON-RPC messages");
  }
  return messages;
}

/**
 * Pull the `data:` payloads out of an SSE body. Each event frame is separated
 * by a blank line; multiple `data:` lines within a frame concatenate with a
 * newline, per the SSE spec.
 */
export function extractSseDataPayloads(body: string): string[] {
  const frames = body.replace(/\r\n/g, "\n").split("\n\n");
  const payloads: string[] = [];
  for (const frame of frames) {
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).replace(/^ /, ""));
      }
    }
    if (dataLines.length > 0) {
      payloads.push(dataLines.join("\n"));
    }
  }
  return payloads;
}

function parseToolsList(result: unknown): McpToolDescriptor[] {
  if (typeof result !== "object" || result === null || !("tools" in result)) {
    throw new McpTransportError("protocol", "tools/list result missing 'tools' array");
  }
  const tools = (result as { tools: unknown }).tools;
  if (!Array.isArray(tools)) {
    throw new McpTransportError("protocol", "tools/list 'tools' was not an array");
  }
  return tools.map((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      throw new McpTransportError("protocol", `tools/list entry ${index} was not an object`);
    }
    const record = entry as Record<string, unknown>;
    const name = record.name;
    if (typeof name !== "string" || name.length === 0) {
      throw new McpTransportError("protocol", `tools/list entry ${index} had no name`);
    }
    const inputSchema =
      typeof record.inputSchema === "object" && record.inputSchema !== null
        ? (record.inputSchema as Record<string, unknown>)
        : { type: "object", properties: {} };
    const descriptor: McpToolDescriptor = { name, inputSchema };
    if (typeof record.description === "string") {
      descriptor.description = record.description;
    }
    return descriptor;
  });
}

function parseCallResult(result: unknown): McpCallResult {
  if (typeof result !== "object" || result === null) {
    throw new McpTransportError("protocol", "tools/call result was not an object");
  }
  const record = result as Record<string, unknown>;
  const content = Array.isArray(record.content) ? (record.content as McpContentItem[]) : [];
  const callResult: McpCallResult = { content };
  if (typeof record.isError === "boolean") {
    callResult.isError = record.isError;
  }
  return callResult;
}
