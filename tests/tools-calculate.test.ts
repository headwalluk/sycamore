import { describe, it, expect } from "vitest";
import { calculateTool } from "../src/tools/calculate.js";

const ctx = { env: "development" as const, flow: "conversation" as const };

describe("calculate tool", () => {
  describe("basic arithmetic", () => {
    it("evaluates addition", async () => {
      const result = await calculateTool.handler({ expression: "2 + 3" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(5);
    });

    it("evaluates multiplication and division", async () => {
      const result = await calculateTool.handler({ expression: "10 * 3 / 5" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(6);
    });

    it("evaluates exponentiation", async () => {
      const result = await calculateTool.handler({ expression: "2 ** 10" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(1024);
    });

    it("evaluates modulo", async () => {
      const result = await calculateTool.handler({ expression: "17 % 5" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(2);
    });

    it("respects operator precedence", async () => {
      const result = await calculateTool.handler({ expression: "2 + 3 * 4" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(14);
    });

    it("respects parentheses", async () => {
      const result = await calculateTool.handler({ expression: "(2 + 3) * 4" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(20);
    });
  });

  describe("Math functions and constants", () => {
    it("evaluates sqrt", async () => {
      const result = await calculateTool.handler({ expression: "sqrt(144)" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(12);
    });

    it("evaluates pow", async () => {
      const result = await calculateTool.handler({ expression: "pow(2, 8)" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(256);
    });

    it("evaluates PI", async () => {
      const result = await calculateTool.handler({ expression: "PI * pow(5, 2)" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBeCloseTo(78.5398, 3);
    });

    it("evaluates round", async () => {
      const result = await calculateTool.handler({ expression: "round(17.8 / 3)" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(6);
    });

    it("evaluates abs of negative number", async () => {
      const result = await calculateTool.handler({ expression: "abs(-42)" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.result).toBe(42);
    });

    it("evaluates min and max", async () => {
      const min = await calculateTool.handler({ expression: "min(3, 7, 1, 9)" }, ctx);
      const max = await calculateTool.handler({ expression: "max(3, 7, 1, 9)" }, ctx);
      expect(min.content.result).toBe(1);
      expect(max.content.result).toBe(9);
    });
  });

  describe("validation and error handling", () => {
    it("rejects empty expressions", async () => {
      const result = await calculateTool.handler({ expression: "" }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("EMPTY_EXPRESSION");
    });

    it("rejects expressions with disallowed characters", async () => {
      const result = await calculateTool.handler({ expression: "require('fs')" }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("INVALID_EXPRESSION");
    });

    it("rejects expressions with variable assignment", async () => {
      const result = await calculateTool.handler({ expression: "x = 5" }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("INVALID_EXPRESSION");
    });

    it("echoes the expression in the output", async () => {
      const result = await calculateTool.handler({ expression: "1 + 1" }, ctx);
      expect(result.content.expression).toBe("1 + 1");
    });
  });

  describe("tool metadata", () => {
    it("has correct metadata", () => {
      expect(calculateTool.name).toBe("calculate");
      expect(calculateTool.category).toBe("system");
      expect(calculateTool.dev_only).toBe(false);
      expect(calculateTool.mcp_exposable).toBe(true);
    });

    it("produces a valid canonical schema", () => {
      const schema = calculateTool.toCanonicalSchema();
      expect(schema.name).toBe("calculate");
      expect(schema.input_schema).toHaveProperty("properties");
    });
  });
});
