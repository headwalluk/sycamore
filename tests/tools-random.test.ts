import { describe, it, expect } from "vitest";
import { randomTool } from "../src/tools/random.js";

const ctx = { env: "development" as const, flow: "conversation" as const };

describe("random tool", () => {
  describe("integer mode", () => {
    it("returns an integer in the default range", async () => {
      const result = await randomTool.handler({ mode: "integer" }, ctx);
      expect(result.success).toBe(true);
      expect(typeof result.content.result).toBe("number");
      expect(result.content.result).toBeGreaterThanOrEqual(1);
      expect(result.content.result).toBeLessThanOrEqual(100);
    });

    it("returns an integer in a custom range", async () => {
      const result = await randomTool.handler({ mode: "integer", min: 5, max: 5 }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(5);
    });

    it("returns multiple integers when count > 1", async () => {
      const result = await randomTool.handler({ mode: "integer", count: 5 }, ctx);
      expect(result.success).toBe(true);
      expect(Array.isArray(result.content.result)).toBe(true);
      expect(result.content.result).toHaveLength(5);
    });

    it("rejects min > max", async () => {
      const result = await randomTool.handler({ mode: "integer", min: 10, max: 5 }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("INVALID_RANGE");
    });
  });

  describe("float mode", () => {
    it("returns a float in [0, 1)", async () => {
      const result = await randomTool.handler({ mode: "float" }, ctx);
      expect(result.success).toBe(true);
      expect(typeof result.content.result).toBe("number");
      expect(result.content.result as number).toBeGreaterThanOrEqual(0);
      expect(result.content.result as number).toBeLessThan(1);
    });
  });

  describe("coin mode", () => {
    it("returns a boolean", async () => {
      const result = await randomTool.handler({ mode: "coin" }, ctx);
      expect(result.success).toBe(true);
      expect(typeof result.content.result).toBe("boolean");
    });

    it("returns multiple results when count > 1", async () => {
      const result = await randomTool.handler({ mode: "coin", count: 10 }, ctx);
      expect(result.success).toBe(true);
      expect(Array.isArray(result.content.result)).toBe(true);
      expect(result.content.result).toHaveLength(10);
    });
  });

  describe("dice mode", () => {
    it("returns a value between 1 and 6 by default", async () => {
      const result = await randomTool.handler({ mode: "dice" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBeGreaterThanOrEqual(1);
      expect(result.content.result).toBeLessThanOrEqual(6);
    });

    it("respects custom sides", async () => {
      const result = await randomTool.handler({ mode: "dice", sides: 20 }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBeGreaterThanOrEqual(1);
      expect(result.content.result).toBeLessThanOrEqual(20);
    });

    it("rejects invalid sides", async () => {
      const result = await randomTool.handler({ mode: "dice", sides: 1 }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("INVALID_SIDES");
    });
  });

  describe("pick mode", () => {
    it("picks from a list", async () => {
      const items = ["red", "green", "blue"];
      const result = await randomTool.handler({ mode: "pick", items }, ctx);
      expect(result.success).toBe(true);
      expect(items).toContain(result.content.result);
    });

    it("picks multiple items", async () => {
      const items = ["a", "b", "c"];
      const result = await randomTool.handler({ mode: "pick", items, count: 3 }, ctx);
      expect(result.success).toBe(true);
      expect(Array.isArray(result.content.result)).toBe(true);
      expect(result.content.result).toHaveLength(3);
    });

    it("rejects empty items", async () => {
      const result = await randomTool.handler({ mode: "pick", items: [] }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("NO_ITEMS");
    });

    it("rejects missing items", async () => {
      const result = await randomTool.handler({ mode: "pick" }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("NO_ITEMS");
    });
  });

  describe("validation", () => {
    it("rejects invalid count", async () => {
      const result = await randomTool.handler({ mode: "integer", count: 0 }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("INVALID_COUNT");
    });
  });

  describe("tool metadata", () => {
    it("has correct metadata", () => {
      expect(randomTool.name).toBe("random");
      expect(randomTool.dev_only).toBe(false);
      expect(randomTool.mcp_exposable).toBe(true);
    });
  });
});
