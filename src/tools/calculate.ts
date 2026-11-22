/**
 * calculate tool — safe arithmetic expression evaluator.
 *
 * LLMs are notoriously unreliable at arithmetic. This tool gives the
 * agent access to exact numeric computation without requiring shell_exec.
 *
 * Security: expressions are validated against a strict allowlist of
 * characters and Math functions before evaluation. No arbitrary JS
 * execution — only numeric expressions.
 */

import { log } from "../lib/log.js";
import type { Tool, ToolResult } from "./types.js";

export interface CalculateInput {
  expression: string;
}

export interface CalculateOutput {
  expression: string;
  result: number;
}

/**
 * Allowed Math functions and constants. The expression can reference
 * these as bare names (e.g. `sqrt(16)`, `PI * 2`).
 */
const ALLOWED_MATH: Record<string, unknown> = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  trunc: Math.trunc,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  pow: Math.pow,
  min: Math.min,
  max: Math.max,
  log: Math.log,
  log2: Math.log2,
  log10: Math.log10,
  exp: Math.exp,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  atan2: Math.atan2,
  PI: Math.PI,
  E: Math.E,
};

const ALLOWED_NAMES = new Set(Object.keys(ALLOWED_MATH));

/**
 * Validate that an expression contains only safe tokens:
 * digits, decimal points, operators, parentheses, commas, whitespace,
 * and allowed function/constant names.
 *
 * Returns an error message if invalid, or null if safe.
 */
function validateExpression(expr: string): string | null {
  // Strip allowed function/constant names to simplify validation.
  let stripped = expr;
  for (const name of ALLOWED_NAMES) {
    stripped = stripped.replaceAll(name, "");
  }

  // After stripping names, only these characters should remain.
  if (!/^[\d\s+\-*/%.(),e]+$/.test(stripped)) {
    const badChars = stripped.replace(/[\d\s+\-*/%.(),e]/g, "");
    return `Expression contains disallowed characters: "${badChars}"`;
  }

  return null;
}

/**
 * Evaluate the expression in a restricted scope where only allowed
 * Math functions and constants are available.
 */
function safeEvaluate(expr: string): number {
  const paramNames = Object.keys(ALLOWED_MATH);
  const paramValues = Object.values(ALLOWED_MATH);

  // Build a function that only has access to our allowed names.
  const fn = new Function(...paramNames, `"use strict"; return (${expr});`);
  const result: unknown = fn(...paramValues);

  if (typeof result !== "number") {
    throw new Error(`Expression did not produce a number: ${typeof result}`);
  }

  return result;
}

export const calculateTool: Tool<CalculateInput, CalculateOutput> = {
  name: "calculate",
  description:
    "Evaluate a mathematical expression and return the exact numeric result. " +
    "Supports arithmetic operators (+, -, *, /, %, **), parentheses, and " +
    "common Math functions (sqrt, pow, abs, ceil, floor, round, log, sin, cos, " +
    "tan, min, max) and constants (PI, E). Use this instead of mental arithmetic.",

  input_schema: {
    type: "object",
    properties: {
      expression: {
        type: "string",
        description:
          'The mathematical expression to evaluate. Examples: "2 + 2", ' +
          '"sqrt(144)", "PI * pow(5, 2)", "round(17.8 / 3)".',
      },
    },
    required: ["expression"],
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

  async handler(input: CalculateInput): Promise<ToolResult<CalculateOutput>> {
    const expr = input.expression.trim();

    if (expr.length === 0) {
      return {
        success: false,
        content: { expression: expr, result: NaN },
        error: { code: "EMPTY_EXPRESSION", message: "Expression is empty." },
      };
    }

    const validationError = validateExpression(expr);
    if (validationError) {
      log.warn("calculate: rejected expression", { expression: expr, reason: validationError });
      return {
        success: false,
        content: { expression: expr, result: NaN },
        error: { code: "INVALID_EXPRESSION", message: validationError },
      };
    }

    try {
      const result = safeEvaluate(expr);
      log.debug("calculate", { expression: expr, result });
      return { success: true, content: { expression: expr, result } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn("calculate: evaluation failed", { expression: expr, error: msg });
      return {
        success: false,
        content: { expression: expr, result: NaN },
        error: { code: "EVALUATION_ERROR", message: msg },
      };
    }
  },
};
