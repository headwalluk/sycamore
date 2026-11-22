import { describe, it, expect } from "vitest";
import { ToolRegistry } from "../src/tools/registry.js";
import type { Tool, ToolResult } from "../src/tools/types.js";

/** Minimal tool for testing. Override fields as needed. */
function makeTool(overrides: Partial<Tool> & { name: string }): Tool {
  return {
    description: `Test tool: ${overrides.name}`,
    input_schema: { type: "object", properties: {}, required: [] },
    category: "system",
    capability_tags: [],
    required_scopes: [],
    available_in: ["conversation"],
    timeout_seconds: 30,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: false,
    toCanonicalSchema() {
      return { name: this.name, description: this.description, input_schema: this.input_schema };
    },
    async handler(): Promise<ToolResult> {
      return { success: true, content: "ok" };
    },
    ...overrides,
  };
}

describe("ToolRegistry", () => {
  // ── Registration ────────────────────────────────────────────────

  describe("registration", () => {
    it("registers a tool and retrieves it by name", () => {
      const registry = new ToolRegistry("development");
      const tool = makeTool({ name: "alpha" });
      registry.register(tool);
      expect(registry.get("alpha")).toBe(tool);
    });

    it("returns undefined for an unregistered name", () => {
      const registry = new ToolRegistry("development");
      expect(registry.get("nonexistent")).toBeUndefined();
    });

    it("throws on duplicate registration", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      expect(() => registry.register(makeTool({ name: "alpha" }))).toThrow(
        'Duplicate tool registration: "alpha"',
      );
    });

    it("lists all registered tools regardless of enablement", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      registry.register(makeTool({ name: "beta" }));
      const names = registry.listAll().map((t) => t.name);
      expect(names.sort()).toEqual(["alpha", "beta"]);
    });
  });

  // ── Enablement (Layer 1) ────────────────────────────────────────

  describe("enablement", () => {
    it("returns no enabled tools when none are enabled", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      expect(registry.getEnabled()).toEqual([]);
    });

    it("returns only enabled tools", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      registry.register(makeTool({ name: "beta" }));
      registry.enable(["alpha"]);
      const names = registry.getEnabled().map((t) => t.name);
      expect(names).toEqual(["alpha"]);
    });

    it("throws when enabling an unregistered tool name", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      expect(() => registry.enable(["alpha", "nonexistent"])).toThrow(
        'Unknown tool in enabled list: "nonexistent"',
      );
    });

    it("replaces the enabled set on each call to enable()", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      registry.register(makeTool({ name: "beta" }));
      registry.enable(["alpha", "beta"]);
      expect(registry.getEnabled()).toHaveLength(2);
      registry.enable(["beta"]);
      expect(registry.getEnabled().map((t) => t.name)).toEqual(["beta"]);
    });
  });

  // ── Dynamic mutation (M37: MCP tools register/unregister at runtime) ──

  describe("enableAdditional", () => {
    it("adds to the enabled set without clearing existing enablement", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      registry.register(makeTool({ name: "beta" }));
      registry.enable(["alpha"]);
      registry.enableAdditional(["beta"]);
      expect(
        registry
          .getEnabled()
          .map((t) => t.name)
          .sort(),
      ).toEqual(["alpha", "beta"]);
    });

    it("throws when enabling an unregistered tool name", () => {
      const registry = new ToolRegistry("development");
      expect(() => registry.enableAdditional(["ghost"])).toThrow(
        'Cannot enable unregistered tool: "ghost"',
      );
    });
  });

  describe("unregister", () => {
    it("removes a tool and drops it from the enabled set", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      registry.enable(["alpha"]);
      registry.unregister("alpha");
      expect(registry.get("alpha")).toBeUndefined();
      expect(registry.getEnabled()).toEqual([]);
    });

    it("is a no-op for an unknown name", () => {
      const registry = new ToolRegistry("development");
      expect(() => registry.unregister("ghost")).not.toThrow();
    });
  });

  describe("replace", () => {
    it("swaps a tool in place while preserving enablement", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha", description: "old" }));
      registry.enable(["alpha"]);
      registry.replace(makeTool({ name: "alpha", description: "new" }));
      expect(registry.get("alpha")?.description).toBe("new");
      expect(registry.getEnabled().map((t) => t.name)).toEqual(["alpha"]);
    });

    it("throws when replacing a tool that isn't registered", () => {
      const registry = new ToolRegistry("development");
      expect(() => registry.replace(makeTool({ name: "ghost" }))).toThrow(
        'Cannot replace unregistered tool: "ghost"',
      );
    });
  });

  // ── dev_only filtering ──────────────────────────────────────────

  describe("dev_only filtering", () => {
    it("includes dev_only tools in development", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "dev_tool", dev_only: true }));
      registry.enable(["dev_tool"]);
      expect(registry.getEnabled().map((t) => t.name)).toEqual(["dev_tool"]);
    });

    it("excludes dev_only tools in production", () => {
      const registry = new ToolRegistry("production");
      registry.register(makeTool({ name: "dev_tool", dev_only: true }));
      registry.enable(["dev_tool"]);
      expect(registry.getEnabled()).toEqual([]);
    });

    it("excludes dev_only tools in test", () => {
      const registry = new ToolRegistry("test");
      registry.register(makeTool({ name: "dev_tool", dev_only: true }));
      registry.enable(["dev_tool"]);
      expect(registry.getEnabled()).toEqual([]);
    });

    it("includes non-dev_only tools in production", () => {
      const registry = new ToolRegistry("production");
      registry.register(makeTool({ name: "prod_tool", dev_only: false }));
      registry.enable(["prod_tool"]);
      expect(registry.getEnabled().map((t) => t.name)).toEqual(["prod_tool"]);
    });
  });

  // ── Schema rendering ────────────────────────────────────────────

  describe("getEnabledSchemas", () => {
    it("returns canonical schemas for all enabled tools", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      registry.register(makeTool({ name: "beta" }));
      registry.enable(["alpha", "beta"]);
      const schemas = registry.getEnabledSchemas();
      expect(schemas).toHaveLength(2);
      expect(schemas[0].name).toBe("alpha");
      expect(schemas[1].name).toBe("beta");
    });

    it("returns an empty array when nothing is enabled", () => {
      const registry = new ToolRegistry("development");
      registry.register(makeTool({ name: "alpha" }));
      expect(registry.getEnabledSchemas()).toEqual([]);
    });

    it("reflects tools registered AFTER a getEnabledTools-style closure is created (Flow A live read)", () => {
      // Mirrors the closure app.ts hands to the chat/socket/trigger deps so MCP
      // tools registered post-startup become visible without a daemon restart.
      const registry = new ToolRegistry("development");
      const getEnabledTools = (): string[] => registry.getEnabledSchemas().map((s) => s.name);

      expect(getEnabledTools()).toEqual([]);

      registry.register(makeTool({ name: "mcp_late" }));
      registry.enableAdditional(["mcp_late"]);

      expect(getEnabledTools()).toEqual(["mcp_late"]);
    });
  });

  // ── Per-tool safety fragment (M25) ──────────────────────────────

  describe("per-tool safety fragment", () => {
    it("appends the resolver's output to the tool's description", () => {
      const resolver = (name: string): string | null =>
        name === "alpha" ? "# Safety\nPause before acting." : null;
      const registry = new ToolRegistry("development", resolver);
      registry.register(makeTool({ name: "alpha", description: "Tool alpha." }));
      registry.enable(["alpha"]);

      const [schema] = registry.getEnabledSchemas();
      expect(schema.description).toContain("Tool alpha.");
      expect(schema.description).toContain("Pause before acting.");
      // Separator between description and safety content.
      expect(schema.description).toMatch(/Tool alpha\.[\s\S]*---[\s\S]*Pause before acting/);
    });

    it("leaves the description untouched when the resolver returns null", () => {
      const resolver = (): string | null => null;
      const registry = new ToolRegistry("development", resolver);
      registry.register(makeTool({ name: "alpha", description: "Tool alpha." }));
      registry.enable(["alpha"]);

      const [schema] = registry.getEnabledSchemas();
      expect(schema.description).toBe("Tool alpha.");
    });

    it("leaves the description untouched when no resolver is configured", () => {
      const registry = new ToolRegistry("development"); // no resolver
      registry.register(makeTool({ name: "alpha", description: "Tool alpha." }));
      registry.enable(["alpha"]);

      const [schema] = registry.getEnabledSchemas();
      expect(schema.description).toBe("Tool alpha.");
    });
  });
});
