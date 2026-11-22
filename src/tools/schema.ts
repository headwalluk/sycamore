/**
 * Provider-specific tool schema rendering.
 *
 * Each tool exposes a single `toCanonicalSchema()` returning
 * `{name, description, input_schema}`. These functions adapt that
 * canonical shape to each LLM provider's native tool format.
 */

import type { CanonicalToolSchema } from "./types.js";

// ── Anthropic ─────────────────────────────────────────────────────

/**
 * Anthropic Messages API tool schema.
 * Nearly 1:1 with the canonical shape — Anthropic's format *is* the
 * reference that the canonical shape was modelled on.
 */
export interface AnthropicToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export function toAnthropicSchema(canonical: CanonicalToolSchema): AnthropicToolSchema {
  return {
    name: canonical.name,
    description: canonical.description,
    input_schema: canonical.input_schema,
  };
}

// ── OpenAI / OpenRouter ───────────────────────────────────────────

/**
 * OpenAI-style tool schema (also used by OpenRouter, Ollama, and most
 * OpenAI-compatible APIs). Wraps the canonical shape in a `function`
 * envelope with `type: "function"`.
 */
export interface OpenAIToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export function toOpenAISchema(canonical: CanonicalToolSchema): OpenAIToolSchema {
  return {
    type: "function",
    function: {
      name: canonical.name,
      description: canonical.description,
      parameters: canonical.input_schema,
    },
  };
}
