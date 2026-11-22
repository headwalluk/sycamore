import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpManager } from "../src/mcp/manager.js";
import { McpTransportError, type McpClient, type McpToolDescriptor } from "../src/mcp/transport.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ToolContext } from "../src/tools/types.js";

const CTX: ToolContext = { env: "test", flow: "conversation" };
const INTERVAL_MS = 60_000;

function descriptor(name: string): McpToolDescriptor {
  return { name, description: `tool ${name}`, inputSchema: { type: "object", properties: {} } };
}

function enabledToolNames(registry: ToolRegistry): string[] {
  return registry
    .getEnabledSchemas()
    .map((s) => s.name)
    .sort();
}

let registry: ToolRegistry;

beforeEach(() => {
  registry = new ToolRegistry("test");
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("McpManager", () => {
  it("does not crash and registers nothing when a server is down at startup", async () => {
    const client: McpClient = {
      discover: async () => {
        throw new McpTransportError("network", "down");
      },
      callTool: async () => ({ content: [] }),
    };
    const manager = new McpManager({
      servers: [{ name: "vt", url: "https://x/mcp", enabled: true }],
      registry,
      healthCheckIntervalMs: INTERVAL_MS,
      requestTimeoutMs: 1000,
      createClient: () => client,
    });

    await manager.start();

    expect(enabledToolNames(registry)).toEqual([]);
    expect(manager.status()).toEqual([{ name: "vt", online: false, toolCount: 0 }]);
    manager.stop();
  });

  it("registers tools on a later health check when the server comes up", async () => {
    let online = false;
    const client: McpClient = {
      discover: async () => {
        if (!online) throw new McpTransportError("network", "down");
        return [descriptor("thing")];
      },
      callTool: async () => ({ content: [] }),
    };
    const manager = new McpManager({
      servers: [{ name: "srv", url: "https://x/mcp", enabled: true }],
      registry,
      healthCheckIntervalMs: INTERVAL_MS,
      requestTimeoutMs: 1000,
      createClient: () => client,
    });

    await manager.start();
    expect(enabledToolNames(registry)).toEqual([]);

    online = true;
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    expect(enabledToolNames(registry)).toEqual(["srv_thing"]);
    expect(manager.status()[0]).toMatchObject({ online: true, toolCount: 1 });
    manager.stop();
  });

  it("keeps tools registered when a server goes offline, and serves a graceful failure", async () => {
    let online = true;
    const client: McpClient = {
      discover: async () => {
        if (!online) throw new McpTransportError("network", "down");
        return [descriptor("thing")];
      },
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    };
    const manager = new McpManager({
      servers: [{ name: "srv", url: "https://x/mcp", enabled: true }],
      registry,
      healthCheckIntervalMs: INTERVAL_MS,
      requestTimeoutMs: 1000,
      createClient: () => client,
    });

    await manager.start();
    expect(enabledToolNames(registry)).toEqual(["srv_thing"]);

    online = false;
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    // Tool stays registered...
    expect(enabledToolNames(registry)).toEqual(["srv_thing"]);
    expect(manager.status()[0]).toMatchObject({ online: false });
    // ...but calling it now yields a graceful unavailable result.
    const tool = registry.get("srv_thing");
    const result = await tool!.handler({}, CTX);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("MCP_SERVER_UNAVAILABLE");
    manager.stop();
  });

  it("unregisters a tool the server stops advertising (schema drift)", async () => {
    let tools = [descriptor("alpha"), descriptor("beta")];
    const client: McpClient = {
      discover: async () => tools,
      callTool: async () => ({ content: [] }),
    };
    const manager = new McpManager({
      servers: [{ name: "srv", url: "https://x/mcp", enabled: true }],
      registry,
      healthCheckIntervalMs: INTERVAL_MS,
      requestTimeoutMs: 1000,
      createClient: () => client,
    });

    await manager.start();
    expect(enabledToolNames(registry)).toEqual(["srv_alpha", "srv_beta"]);

    tools = [descriptor("alpha")];
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    expect(enabledToolNames(registry)).toEqual(["srv_alpha"]);
    expect(registry.get("srv_beta")).toBeUndefined();
    manager.stop();
  });

  it("stops probing after stop()", async () => {
    const discover = vi.fn(async () => [descriptor("thing")]);
    const client: McpClient = { discover, callTool: async () => ({ content: [] }) };
    const manager = new McpManager({
      servers: [{ name: "srv", url: "https://x/mcp", enabled: true }],
      registry,
      healthCheckIntervalMs: INTERVAL_MS,
      requestTimeoutMs: 1000,
      createClient: () => client,
    });

    await manager.start();
    const callsAfterStart = discover.mock.calls.length;
    manager.stop();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(discover.mock.calls.length).toBe(callsAfterStart);
  });

  it("skips disabled servers entirely", async () => {
    const createClient = vi.fn(() => ({
      discover: async () => [descriptor("thing")],
      callTool: async () => ({ content: [] }),
    }));
    const manager = new McpManager({
      servers: [{ name: "off", url: "https://x/mcp", enabled: false }],
      registry,
      healthCheckIntervalMs: INTERVAL_MS,
      requestTimeoutMs: 1000,
      createClient,
    });

    await manager.start();
    expect(createClient).not.toHaveBeenCalled();
    expect(enabledToolNames(registry)).toEqual([]);
    manager.stop();
  });
});
