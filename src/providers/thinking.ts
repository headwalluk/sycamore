/**
 * Thinking (reasoning) controls per model family.
 *
 * Newer Claude models think by default: a request that leaves out the
 * `thinking` parameter runs adaptive thinking on Sonnet 5, Opus 5, Haiku
 * 5.5 and later, and on Fable. Thinking tokens come out of the same `max_tokens`
 * budget as the answer and are billed as output. Sycamore doesn't use
 * thinking blocks (the provider drops them), so on a large single-shot
 * rewrite the model can spend most of its budget thinking and run out
 * before it finishes the part we actually parse.
 *
 * That's what stalled Zee's long-term decant from 2026-07-02, the day the
 * `code` alias moved to Sonnet 5: every nightly rollup came back with no
 * complete FILE block.
 *
 * Callers opt in per request with `thinking: "minimal"` on the canonical
 * request, meaning "as little thinking as this model allows". Chat leaves
 * it unset and keeps the model's default, because turning thinking off in
 * agentic tool loops has its own failure modes (tool calls written as
 * text, leaked `<thinking>` tags).
 *
 * Like `sampling-params.ts`, this is a flat substring list rather than a
 * capability schema. Two families of rule:
 *
 *   - Thinks by default, and turns it off with `{type: "between_tools"}`
 *     rather than `disabled` (a 400 there): Sonnet 5.5. The model still
 *     writes short progress notes between tool calls, as thinking blocks;
 *     without tools the reply is text only. Accepted at effort `high` or
 *     below, and `high` is the default.
 *   - Thinks by default, but accepts `{type: "disabled"}`: Sonnet 5, Opus 5
 *     and Haiku 5.5. (Opus 5 and Haiku 5.5 accept it only at effort `high`
 *     or below; we never raise effort, and their defaults are `high` and
 *     `medium`, so disabled is safe.)
 *   - Thinks by default and can't be disabled (a 400 if you try): Opus 5.5
 *     and later, Fable and Mythos. The lowest setting is effort `low`.
 *
 * Everything else (Haiku 4.5, the Sonnet/Opus 4.x models) only thinks when
 * asked to, so "minimal" needs nothing on the wire.
 */

/** Values for `CanonicalRequest.thinking`. */
export const THINKING_MODES = {
  /** As little thinking as the model allows. For mechanical single-shot rewrites. */
  minimal: "minimal",
} as const;

export type ThinkingMode = (typeof THINKING_MODES)[keyof typeof THINKING_MODES];

/**
 * Families where thinking can't be turned off. Checked first, because
 * `opus-5-5` would otherwise also match the `opus-5` entry below.
 */
export const MODELS_WITH_ALWAYS_ON_THINKING: readonly string[] = [
  "opus-5-5",
  "fable-5",
  "mythos-5",
];

/**
 * Families that think unless told not to, and turn it off with
 * `{type: "between_tools"}`. Checked before the list below, because
 * `sonnet-5-5` would otherwise also match its `sonnet-5` entry.
 */
export const MODELS_WITH_BETWEEN_TOOLS_THINKING: readonly string[] = ["sonnet-5-5"];

/** Families that think unless told not to, and accept `{type: "disabled"}`. */
export const MODELS_WITH_DEFAULT_THINKING: readonly string[] = ["sonnet-5", "opus-5", "haiku-5"];

/** Effort level for models whose thinking can't be disabled. */
export const MINIMAL_THINKING_EFFORT = "low";

/** The Anthropic request fields that realise "minimal" thinking for a model. */
export interface MinimalThinkingParams {
  thinking?: { type: "disabled" } | { type: "between_tools" };
  output_config?: { effort: typeof MINIMAL_THINKING_EFFORT };
}

/**
 * The request fields that keep a model's thinking to a minimum. Returns an
 * empty object for models that don't think unless asked.
 */
export function minimalThinkingParams(model: string): MinimalThinkingParams {
  const normalized = model.toLowerCase();

  const isAlwaysOn = MODELS_WITH_ALWAYS_ON_THINKING.some((family) => normalized.includes(family));
  if (isAlwaysOn) {
    return { output_config: { effort: MINIMAL_THINKING_EFFORT } };
  }

  const offIsBetweenTools = MODELS_WITH_BETWEEN_TOOLS_THINKING.some((family) =>
    normalized.includes(family),
  );
  if (offIsBetweenTools) {
    return { thinking: { type: "between_tools" } };
  }

  const thinksByDefault = MODELS_WITH_DEFAULT_THINKING.some((family) =>
    normalized.includes(family),
  );
  if (thinksByDefault) {
    return { thinking: { type: "disabled" } };
  }

  return {};
}

// ── OpenRouter ───────────────────────────────────────────────────

/**
 * OpenRouter's model ids for Claude start with this. Claude routed through
 * OpenRouter is left alone: there an effort setting can switch thinking *on*
 * for a model that otherwise wouldn't think (Haiku 4.5).
 */
const OPENROUTER_ANTHROPIC_PREFIX = "anthropic/";

/** The OpenRouter request field that realises "minimal" thinking. */
export interface OpenRouterReasoningParams {
  reasoning?: { effort: typeof MINIMAL_THINKING_EFFORT };
}

/**
 * The OpenRouter `reasoning` field for a "minimal" request. Reasoning models
 * behind OpenRouter (Gemini Flash, say) otherwise reason at full depth, and
 * the reasoning comes out of `max_tokens`. Measured on Gemini 3.8 Flash with a
 * change-sweep fix call (M56, 2026-10-14): no field, 8,503 reasoning tokens in
 * 50 s; `effort: "low"`, none, in 4 s, with the same edits. `enabled: false`
 * is a 400 there ("Reasoning is mandatory"), so low effort is the floor.
 * OpenRouter ignores the field for models that don't reason.
 */
export function minimalReasoningForOpenRouter(model: string): OpenRouterReasoningParams {
  const isClaude = model.toLowerCase().startsWith(OPENROUTER_ANTHROPIC_PREFIX);
  if (isClaude) return {};
  return { reasoning: { effort: MINIMAL_THINKING_EFFORT } };
}
