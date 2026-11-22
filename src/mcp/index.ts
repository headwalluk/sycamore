/**
 * MCP client subsystem — connect to remote MCP servers and expose their tools
 * to the agent loop.
 */

export { McpManager } from "./manager.js";
export type {
  McpManagerDeps,
  McpServerConfig,
  McpServerStatus,
  McpClientFactory,
} from "./manager.js";
export { createMcpClient, McpTransportError, MCP_PROTOCOL_VERSION } from "./transport.js";
export type {
  McpClient,
  McpToolDescriptor,
  McpCallResult,
  McpContentItem,
  McpTransportErrorKind,
} from "./transport.js";
export { wrapMcpTool, sanitizeMcpToolName } from "./tool-wrapper.js";
export type { McpToolOutput } from "./tool-wrapper.js";
export { MCP_UNTRUSTED_FRAGMENT } from "./safety-fragment.js";
