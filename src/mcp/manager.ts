/**
 * MCP manager — owns the lifecycle of every configured remote MCP server:
 * discovery, tool registration, and the periodic health check that keeps a
 * long-running daemon's view of remote availability fresh WITHOUT a restart.
 *
 * Why a health check at all: Sycamore is always-on. A remote server may be
 * down when the daemon starts and come up an hour later, or be up at start and
 * drop offline for a while. We must not restart to re-verify. So `start()`
 * does an immediate, bounded, non-fatal discovery pass, and a timer re-probes
 * every server on `health_check_interval_seconds` thereafter.
 *
 * Availability policy (see docs/mcp.md):
 *  - server comes online  → discover + register its tools (live, post-startup)
 *  - server goes offline  → KEEP its tools registered, flip the online flag;
 *                           the wrapped handler returns a graceful "unavailable"
 *                           result. This keeps the Anthropic tool-cache stable
 *                           and lets the agent tell the operator "X is down".
 *  - tool vanishes on a successful re-probe (schema drift) → unregister it.
 *
 * Mirrors the Scheduler's start()/stop() shape (`src/scheduler/index.ts`).
 */

import { log } from "../lib/log.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { Tool } from "../tools/types.js";
import { createMcpClient, type McpClient } from "./transport.js";
import { wrapMcpTool } from "./tool-wrapper.js";

export interface McpServerConfig {
  name: string;
  url: string;
  enabled: boolean;
}

/** Factory signature — injectable so tests can supply a fake transport. */
export type McpClientFactory = (opts: {
  url: string;
  requestTimeoutMs: number;
  protocolVersion?: string;
}) => McpClient;

export interface McpManagerDeps {
  servers: McpServerConfig[];
  registry: ToolRegistry;
  healthCheckIntervalMs: number;
  requestTimeoutMs: number;
  protocolVersion?: string;
  /** Defaults to the real streamable-http transport; overridden in tests. */
  createClient?: McpClientFactory;
}

interface ServerState {
  config: McpServerConfig;
  client: McpClient;
  online: boolean;
  registeredToolNames: Set<string>;
}

export interface McpServerStatus {
  name: string;
  online: boolean;
  toolCount: number;
}

export class McpManager {
  private readonly deps: McpManagerDeps;
  private readonly createClient: McpClientFactory;
  private readonly states: ServerState[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopping = false;

  constructor(deps: McpManagerDeps) {
    this.deps = deps;
    this.createClient = deps.createClient ?? createMcpClient;
  }

  /**
   * Discover all enabled servers (bounded, parallel, non-fatal) and start the
   * health-check timer. A dead server delays startup by at most one request
   * timeout — never crashes the daemon and never blocks indefinitely.
   */
  async start(): Promise<void> {
    const enabled = this.deps.servers.filter((s) => s.enabled);
    if (enabled.length === 0) {
      log.info("mcp: no servers enabled");
      return;
    }

    for (const config of enabled) {
      const client = this.createClient({
        url: config.url,
        requestTimeoutMs: this.deps.requestTimeoutMs,
        protocolVersion: this.deps.protocolVersion,
      });
      this.states.push({ config, client, online: false, registeredToolNames: new Set() });
    }

    await Promise.allSettled(this.states.map((s) => this.probeServer(s)));

    const onlineCount = this.states.filter((s) => s.online).length;
    log.info("mcp: started", {
      servers: this.states.length,
      online: onlineCount,
      interval_ms: this.deps.healthCheckIntervalMs,
    });

    this.timer = setInterval(() => {
      void this.tick();
    }, this.deps.healthCheckIntervalMs);
  }

  /** Stop the health-check timer. Synchronous — no in-flight work to drain. */
  stop(): void {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    log.info("mcp: stopped");
  }

  /** Current per-server availability — for diagnostics / future CLI surface. */
  status(): McpServerStatus[] {
    return this.states.map((s) => ({
      name: s.config.name,
      online: s.online,
      toolCount: s.registeredToolNames.size,
    }));
  }

  /** Re-probe every server. Re-entrancy-guarded against a slow previous tick. */
  private async tick(): Promise<void> {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      await Promise.allSettled(this.states.map((s) => this.probeServer(s)));
    } finally {
      this.ticking = false;
    }
  }

  private async probeServer(state: ServerState): Promise<void> {
    try {
      const descriptors = await state.client.discover();
      const wasOnline = state.online;
      state.online = true;
      this.reconcile(state, descriptors);
      if (!wasOnline) {
        log.info("mcp: server online", {
          server: state.config.name,
          tools: state.registeredToolNames.size,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const wasOnline = state.online;
      state.online = false;
      if (wasOnline) {
        log.warn("mcp: server went offline (tools kept registered)", {
          server: state.config.name,
          error: message,
        });
      } else {
        log.warn("mcp: server unreachable, will retry", {
          server: state.config.name,
          error: message,
        });
      }
    }
  }

  /**
   * Reconcile the registry against a fresh `tools/list`: register newcomers
   * (and enable them live), replace tools that are still present (schema
   * refresh), and unregister tools the server no longer advertises.
   */
  private reconcile(state: ServerState, descriptors: { name: string }[]): void {
    const timeoutSeconds = Math.ceil(this.deps.requestTimeoutMs / 1000);
    const desired = new Map<string, Tool>();

    for (const descriptor of descriptors) {
      let tool: Tool;
      try {
        tool = wrapMcpTool({
          serverName: state.config.name,
          // descriptor carries inputSchema/description too; typed loosely here
          // to keep the reconcile signature small.
          descriptor: descriptor as Parameters<typeof wrapMcpTool>[0]["descriptor"],
          client: state.client,
          isServerOnline: () => state.online,
          timeoutSeconds,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn("mcp: skipping tool with unusable name", {
          server: state.config.name,
          tool: descriptor.name,
          error: message,
        });
        continue;
      }
      desired.set(tool.name, tool);
    }

    // Drop tools the server no longer advertises.
    for (const existing of [...state.registeredToolNames]) {
      if (!desired.has(existing)) {
        this.deps.registry.unregister(existing);
        state.registeredToolNames.delete(existing);
      }
    }

    const newlyEnabled: string[] = [];
    for (const [toolName, tool] of desired) {
      if (state.registeredToolNames.has(toolName)) {
        this.deps.registry.replace(tool);
        continue;
      }
      // A name we don't own already exists — collision with a built-in or
      // another server. Don't clobber it; log and skip.
      if (this.deps.registry.get(toolName)) {
        log.warn("mcp: tool name already registered elsewhere, skipping", {
          server: state.config.name,
          tool: toolName,
        });
        continue;
      }
      this.deps.registry.register(tool);
      state.registeredToolNames.add(toolName);
      newlyEnabled.push(toolName);
    }

    if (newlyEnabled.length > 0) {
      this.deps.registry.enableAdditional(newlyEnabled);
    }
  }
}
