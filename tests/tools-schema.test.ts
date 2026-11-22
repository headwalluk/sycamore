import { describe, it, expect } from "vitest";
import { toAnthropicSchema, toOpenAISchema } from "../src/tools/schema.js";
import type { CanonicalToolSchema } from "../src/tools/types.js";

const sampleSchema: CanonicalToolSchema = {
  name: "web_fetch",
  description: "Fetch a URL and return its content as markdown.",
  input_schema: {
    type: "object",
    properties: {
      url: { type: "string", description: "The URL to fetch." },
    },
    required: ["url"],
  },
};

describe("tool schema rendering", () => {
  describe("toAnthropicSchema", () => {
    it("preserves name, description, and input_schema", () => {
      const result = toAnthropicSchema(sampleSchema);
      expect(result.name).toBe("web_fetch");
      expect(result.description).toBe("Fetch a URL and return its content as markdown.");
      expect(result.input_schema).toEqual(sampleSchema.input_schema);
    });

    it("returns a new object (not the same reference)", () => {
      const result = toAnthropicSchema(sampleSchema);
      expect(result).not.toBe(sampleSchema);
    });
  });

  describe("toOpenAISchema", () => {
    it("wraps the canonical schema in a function envelope", () => {
      const result = toOpenAISchema(sampleSchema);
      expect(result.type).toBe("function");
      expect(result.function.name).toBe("web_fetch");
      expect(result.function.description).toBe("Fetch a URL and return its content as markdown.");
      expect(result.function.parameters).toEqual(sampleSchema.input_schema);
    });
  });
});
