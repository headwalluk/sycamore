/**
 * Tool registry.
 *
 * Single registry per Sycamore instance, populated at startup. Implements
 * Layer 1 (operator enablement) and dev_only filtering. Layers 2–4
 * (per-principal, per-dispatch, scope checks) are applied at dispatch time
 * by the runner, not here.
 */

import { log } from "../lib/log.js";
import { attachSafetyFragment, type ToolSafetyResolver } from "./safety.js";
import type { CanonicalToolSchema, Tool } from "./types.js";

export class ToolRegistry {
  /** All registered tools, by name. */
  private readonly tools = new Map<string, Tool>();

  /** Names the operator has enabled (Layer 1). */
  private readonly enabledNames = new Set<string>();
  /**
   * Tools enabled regardless of `[tools].enabled`: built-ins that other parts
   * of Sycamore depend on (the memory block tells the model to use
   * `catalog_read`, so it must exist). `enable()` never clears these.
   */
  private readonly alwaysEnabledNames = new Set<string>();

  /** Current environment — used for dev_only filtering. */
  private readonly env: string;

  /**
   * Optional per-tool safety fragment resolver. When set, each enabled
   * tool's canonical description is suffixed with the resolver's output
   * (default in-tree `safety.md` plus optional operator override from
   * `~/.sycamore/safety/tools/<name>.md`). See `src/tools/safety.ts`.
   */
  private readonly safetyResolver: ToolSafetyResolver | undefined;

  constructor(env: string, safetyResolver?: ToolSafetyResolver) {
    this.env = env;
    this.safetyResolver = safetyResolver;
  }

  /**
   * Register a tool. Called at startup for each tool in `src/tools/`.
   * Throws on duplicate names — a build-time bug, not a runtime condition.
   */
  register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate tool registration: "${tool.name}"`);
    }
    this.tools.set(tool.name, tool);
    log.debug("tool registered", { tool: tool.name, category: tool.category });
  }

  /**
   * Register a tool that is always enabled, whatever the operator's list says.
   * Only for read-only built-ins that the rest of Sycamore depends on, or for
   * tools whose own config section is the operator's opt-in (`note_to_self`,
   * registered only when `[monologue] enabled = true`).
   */
  registerAlwaysEnabled(tool: Tool): void {
    this.register(tool);
    this.alwaysEnabledNames.add(tool.name);
  }

  /**
   * Set the operator-enabled tool list (Layer 1).
   * Throws if any name doesn't match a registered tool — catches typos
   * at startup, not at dispatch time.
   */
  enable(names: readonly string[]): void {
    this.enabledNames.clear();
    for (const name of names) {
      if (!this.tools.has(name)) {
        throw new Error(
          `Unknown tool in enabled list: "${name}". ` +
            `Registered tools: ${[...this.tools.keys()].sort().join(", ")}`,
        );
      }
      this.enabledNames.add(name);
    }
    log.info("tools enabled", { count: this.enabledNames.size, tools: [...this.enabledNames] });
  }

  /**
   * Enable tools that were registered AFTER the startup `enable()` call —
   * used by the MCP manager when a server comes online post-startup and its
   * tools are discovered and registered live. Additive: unlike `enable()`,
   * this does NOT clear the existing enabled set. Throws on unknown names so
   * a caller can't enable a tool it forgot to register first.
   */
  enableAdditional(names: readonly string[]): void {
    for (const name of names) {
      if (!this.tools.has(name)) {
        throw new Error(`Cannot enable unregistered tool: "${name}"`);
      }
      this.enabledNames.add(name);
    }
    log.info("tools enabled (additional)", { count: names.length, tools: [...names] });
  }

  /**
   * Remove a tool entirely. Used when an MCP server drops a tool it
   * previously advertised (genuine schema drift found on a successful
   * re-probe), not for transient outages. Idempotent — removing an
   * unknown name is a no-op.
   */
  unregister(name: string): void {
    if (!this.tools.has(name)) return;
    this.tools.delete(name);
    this.enabledNames.delete(name);
    this.alwaysEnabledNames.delete(name);
    log.info("tool unregistered", { tool: name });
  }

  /**
   * Replace an already-registered tool in place, preserving its enablement.
   * Used by the MCP manager to refresh a wrapped tool's schema when a server
   * re-advertises it on a successful re-probe. Throws if the tool isn't
   * registered — replacing a non-existent tool is a caller bug, not a
   * runtime condition (use `register()` for new tools).
   */
  replace(tool: Tool): void {
    if (!this.tools.has(tool.name)) {
      throw new Error(`Cannot replace unregistered tool: "${tool.name}"`);
    }
    this.tools.set(tool.name, tool);
    log.debug("tool replaced", { tool: tool.name, category: tool.category });
  }

  /** Look up a tool by name, regardless of enablement. */
  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /**
   * Return tools that pass Layer 1 (operator-enabled) and the dev_only
   * gate. This is the set the runner starts from before applying Layers 2–4.
   */
  getEnabled(): Tool[] {
    const result: Tool[] = [];
    const names = new Set([...this.enabledNames, ...this.alwaysEnabledNames]);
    for (const name of names) {
      const tool = this.tools.get(name);
      if (!tool) continue;
      if (tool.dev_only && this.env !== "development") continue;
      result.push(tool);
    }
    return result;
  }

  /** All registered tools, regardless of enablement. */
  listAll(): Tool[] {
    return [...this.tools.values()];
  }

  /** Canonical schemas for all enabled tools — ready for provider adaptation. */
  getEnabledSchemas(): CanonicalToolSchema[] {
    return this.getEnabled().map((t) => {
      const schema = t.toCanonicalSchema();
      if (!this.safetyResolver) return schema;
      const fragment = this.safetyResolver(t.name);
      if (!fragment) return schema;
      return {
        ...schema,
        description: attachSafetyFragment(schema.description, fragment),
      };
    });
  }
}
