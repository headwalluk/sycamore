/**
 * Wrap a remote MCP tool (as advertised by `tools/list`) into a Sycamore
 * `Tool`, so it participates in the normal dispatch loop alongside built-in
 * tools.
 *
 * The wrapped tool's `name` is namespaced `<server>_<tool>` (sanitised to
 * Anthropic's `^[a-zA-Z0-9_-]{1,64}$`), its `input_schema` is the server's
 * JSON Schema verbatim, and its `handler` marshals the call back to the server
 * via the `McpClient`. The untrusted-data safety fragment is baked into the
 * description at wrap time (there is no in-tree `safety.md` for a
 * runtime-discovered tool — see `safety-fragment.ts`).
 *
 * Per the `Tool` contract the handler never throws: transport failures and
 * known-offline servers both come back as a structured failing `ToolResult`.
 */

import { createHash } from "node:crypto";
import { attachSafetyFragment } from "../tools/safety.js";
import type { CostHint, Tool, ToolResult } from "../tools/types.js";
import type { ToolResultContentBlock } from "../providers/types.js";
import { log } from "../lib/log.js";
import { MCP_UNTRUSTED_FRAGMENT } from "./safety-fragment.js";
import { McpTransportError, type McpClient, type McpToolDescriptor } from "./transport.js";

const MAX_TOOL_NAME_LENGTH = 64;
const HASH_SUFFIX_LENGTH = 6;

/** Structured output for a wrapped MCP tool call. Stringified into the tool_result. */
export interface McpToolOutput {
  server: string;
  tool: string;
  is_error: boolean;
  /** Joined text content from the server's response — the part the model reads. */
  text: string;
  /** Count of non-text blocks (e.g. images) carried on `contentBlocks`, if any. */
  media_blocks?: number;
}

/**
 * Build the namespaced, sanitised tool name. Lowercases, replaces any
 * character outside Anthropic's allowed set with `_`, collapses runs of `_`,
 * and truncates to 64 chars — appending a short content hash when truncation
 * would otherwise risk collisions.
 */
export function sanitizeMcpToolName(serverName: string, toolName: string): string {
  const raw = `${serverName}_${toolName}`;
  let cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_")
    .replace(/_{2,}/g, "_");

  if (cleaned.length === 0) {
    throw new Error(
      `MCP tool name sanitised to empty string (server="${serverName}", tool="${toolName}")`,
    );
  }

  if (cleaned.length > MAX_TOOL_NAME_LENGTH) {
    const hash = createHash("sha1").update(raw).digest("hex").slice(0, HASH_SUFFIX_LENGTH);
    const head = cleaned.slice(0, MAX_TOOL_NAME_LENGTH - HASH_SUFFIX_LENGTH - 1);
    cleaned = `${head}_${hash}`;
  }

  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleaned)) {
    throw new Error(`MCP tool name failed validation after sanitising: "${cleaned}"`);
  }
  return cleaned;
}

export interface WrapMcpToolOptions {
  serverName: string;
  descriptor: McpToolDescriptor;
  client: McpClient;
  /** Closure into the manager's per-server state — true while the server is reachable. */
  isServerOnline: () => boolean;
  /** Per-call timeout in seconds, surfaced as the tool's `timeout_seconds`. */
  timeoutSeconds: number;
  costHint?: CostHint;
}

export function wrapMcpTool(opts: WrapMcpToolOptions): Tool<unknown, McpToolOutput> {
  const { serverName, descriptor, client, isServerOnline } = opts;
  const name = sanitizeMcpToolName(serverName, descriptor.name);
  const baseDescription =
    descriptor.description ??
    `Tool "${descriptor.name}" provided by the "${serverName}" MCP server.`;
  const description = attachSafetyFragment(baseDescription, MCP_UNTRUSTED_FRAGMENT);
  const inputSchema =
    Object.keys(descriptor.inputSchema).length > 0
      ? descriptor.inputSchema
      : { type: "object", properties: {} };

  return {
    name,
    description,
    input_schema: inputSchema,
    category: "web",
    capability_tags: ["network_egress"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler"],
    timeout_seconds: opts.timeoutSeconds,
    cost_hint: opts.costHint ?? "medium",
    dev_only: false,
    // We consume remote tools; we don't re-export them through our own server.
    mcp_exposable: false,

    toCanonicalSchema() {
      return { name: this.name, description: this.description, input_schema: this.input_schema };
    },

    async handler(input: unknown): Promise<ToolResult<McpToolOutput>> {
      if (!isServerOnline()) {
        return {
          success: false,
          content: {
            server: serverName,
            tool: descriptor.name,
            is_error: true,
            text: `The "${serverName}" MCP server is currently unreachable. Tell the operator it is down and offer to try again later.`,
          },
          error: {
            code: "MCP_SERVER_UNAVAILABLE",
            message: `MCP server "${serverName}" is offline`,
          },
        };
      }

      try {
        const result = await client.callTool(descriptor.name, input);
        const blocks: ToolResultContentBlock[] = [];
        const textParts: string[] = [];

        for (const item of result.content) {
          if (item.type === "text" && typeof item.text === "string") {
            textParts.push(item.text);
            blocks.push({ type: "text", text: item.text });
          } else if (item.type === "image" && item.data && item.mimeType) {
            blocks.push({ type: "image", media_type: item.mimeType, data: item.data });
          }
        }

        const mediaCount = blocks.filter((b) => b.type === "image").length;
        const text =
          textParts.length > 0
            ? textParts.join("\n")
            : mediaCount > 0
              ? `[${mediaCount} image block(s) returned]`
              : "[no content returned]";

        const content: McpToolOutput = {
          server: serverName,
          tool: descriptor.name,
          is_error: result.isError === true,
          text,
          ...(mediaCount > 0 && { media_blocks: mediaCount }),
        };

        log.debug("mcp tool call complete", {
          server: serverName,
          tool: descriptor.name,
          is_error: content.is_error,
          media_blocks: mediaCount,
        });

        return {
          success: result.isError !== true,
          content,
          // Only carry blocks when there's media — text already rides in `content`,
          // and an empty array would confuse downstream adopters.
          ...(mediaCount > 0 && { contentBlocks: blocks }),
        };
      } catch (err) {
        const { code, message } = mapTransportError(err);
        log.warn("mcp tool call failed", {
          server: serverName,
          tool: descriptor.name,
          code,
          error: message,
        });
        return {
          success: false,
          content: {
            server: serverName,
            tool: descriptor.name,
            is_error: true,
            text: `The call to "${descriptor.name}" on the "${serverName}" MCP server failed: ${message}`,
          },
          error: { code, message },
        };
      }
    },
  };
}

function mapTransportError(err: unknown): { code: string; message: string } {
  if (err instanceof McpTransportError) {
    const code = `MCP_${err.kind.toUpperCase()}`;
    return { code, message: err.message };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { code: "MCP_UNKNOWN", message };
}
