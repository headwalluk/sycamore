/**
 * random tool — cryptographically random values.
 *
 * LLMs cannot generate random numbers — their output is deterministic
 * given the same input. This tool provides genuine randomness via
 * Node's crypto module.
 */

import { randomInt } from "node:crypto";
import { log } from "../lib/log.js";
import type { Tool, ToolResult } from "./types.js";

export interface RandomInput {
  mode: "integer" | "float" | "coin" | "dice" | "pick";
  min?: number;
  max?: number;
  sides?: number;
  count?: number;
  items?: string[];
}

export interface RandomOutput {
  mode: string;
  result: number | number[] | string | string[] | boolean | boolean[];
}

const DEFAULT_DICE_SIDES = 6;
const DEFAULT_COUNT = 1;
const DEFAULT_MIN = 1;
const DEFAULT_MAX = 100;

export const randomTool: Tool<RandomInput, RandomOutput> = {
  name: "random",
  description:
    "Generate cryptographically random values. Modes: " +
    '"integer" (random int in [min, max], default 1-100), ' +
    '"float" (random float in [0, 1)), ' +
    '"coin" (true = heads, false = tails), ' +
    '"dice" (roll one or more dice with N sides, default 6), ' +
    '"pick" (choose one or more items from a list). ' +
    "Use count > 1 for multiple results.",

  input_schema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["integer", "float", "coin", "dice", "pick"],
        description: "The type of random value to generate.",
      },
      min: {
        type: "number",
        description: "Minimum value (inclusive) for integer mode. Default: 1.",
      },
      max: {
        type: "number",
        description: "Maximum value (inclusive) for integer mode. Default: 100.",
      },
      sides: {
        type: "number",
        description: "Number of sides on each die for dice mode. Default: 6.",
      },
      count: {
        type: "number",
        description: "Number of results to generate. Default: 1.",
      },
      items: {
        type: "array",
        items: { type: "string" },
        description: "List of items to pick from (pick mode only).",
      },
    },
    required: ["mode"],
  },

  category: "system",
  capability_tags: [],
  required_scopes: ["chat"],
  available_in: ["conversation", "task_iteration", "handler", "always"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: true,

  toCanonicalSchema() {
    return {
      name: this.name,
      description: this.description,
      input_schema: this.input_schema,
    };
  },

  async handler(input: RandomInput): Promise<ToolResult<RandomOutput>> {
    const count = input.count ?? DEFAULT_COUNT;

    if (count < 1 || count > 1000 || !Number.isInteger(count)) {
      return {
        success: false,
        content: { mode: input.mode, result: [] },
        error: { code: "INVALID_COUNT", message: "count must be an integer between 1 and 1000." },
      };
    }

    try {
      switch (input.mode) {
        case "integer": {
          const min = input.min ?? DEFAULT_MIN;
          const max = input.max ?? DEFAULT_MAX;
          if (min > max) {
            return {
              success: false,
              content: { mode: "integer", result: [] },
              error: { code: "INVALID_RANGE", message: `min (${min}) must be <= max (${max}).` },
            };
          }
          // randomInt upper bound is exclusive, so +1.
          const results = Array.from({ length: count }, () => randomInt(min, max + 1));
          const result = count === 1 ? results[0] : results;
          log.debug("random integer", { min, max, count, result });
          return { success: true, content: { mode: "integer", result } };
        }

        case "float": {
          const results = Array.from({ length: count }, () => randomInt(0, 2 ** 32) / 2 ** 32);
          const result = count === 1 ? results[0] : results;
          log.debug("random float", { count, result });
          return { success: true, content: { mode: "float", result } };
        }

        case "coin": {
          const results = Array.from({ length: count }, () => randomInt(0, 2) === 1);
          const result = count === 1 ? results[0] : results;
          log.debug("random coin", { count, result });
          return { success: true, content: { mode: "coin", result } };
        }

        case "dice": {
          const sides = input.sides ?? DEFAULT_DICE_SIDES;
          if (sides < 2 || sides > 1000 || !Number.isInteger(sides)) {
            return {
              success: false,
              content: { mode: "dice", result: [] },
              error: {
                code: "INVALID_SIDES",
                message: "sides must be an integer between 2 and 1000.",
              },
            };
          }
          const results = Array.from({ length: count }, () => randomInt(1, sides + 1));
          const result = count === 1 ? results[0] : results;
          log.debug("random dice", { sides, count, result });
          return { success: true, content: { mode: "dice", result } };
        }

        case "pick": {
          const items = input.items;
          if (!items || items.length === 0) {
            return {
              success: false,
              content: { mode: "pick", result: [] },
              error: {
                code: "NO_ITEMS",
                message: "items array is required and must not be empty for pick mode.",
              },
            };
          }
          const results = Array.from({ length: count }, () => items[randomInt(0, items.length)]);
          const result = count === 1 ? results[0] : results;
          log.debug("random pick", { itemCount: items.length, count, result });
          return { success: true, content: { mode: "pick", result } };
        }

        default:
          return {
            success: false,
            content: { mode: String(input.mode), result: [] },
            error: {
              code: "UNKNOWN_MODE",
              message: `Unknown mode: "${String(input.mode)}". Use integer, float, coin, dice, or pick.`,
            },
          };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error("random: unexpected error", { mode: input.mode, error: msg });
      return {
        success: false,
        content: { mode: input.mode, result: [] },
        error: { code: "RANDOM_ERROR", message: msg },
      };
    }
  },
};
