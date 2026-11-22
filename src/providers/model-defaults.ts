/**
 * Model-family defaults — context windows and modalities the catalogue
 * falls back to when a provider's own listModels() response omits them.
 *
 * Precedence: operator override > provider-reported
 * > hardcoded default > undefined (caller decides what to do).
 *
 * Matching rule: longest-prefix-match against the model id, case
 * sensitive. This matters — `qwen2.5-instruct:1.5b` must bucket under
 * the `qwen2.5` entry, not the `qwen2` one. Keys are sorted by length
 * descending at module load so we scan long entries first.
 *
 * Keep this table edited by hand for now. A future enhancement could
 * scrape upstream Modelfile metadata, but the maintenance cost hasn't
 * started to hurt yet.
 */
import type { ModelInfo, ModelModalities } from "./base.js";

export interface ModelFamilyDefault {
  /** Substring to match against a model id (after the provider/ prefix is stripped). */
  prefix: string;
  contextTokens?: number;
  modalities?: ModelModalities;
}

/**
 * Canonical defaults. Order doesn't matter here — resolution sorts by
 * prefix length at lookup time.
 */
const DEFAULT_TABLE: ModelFamilyDefault[] = [
  // Anthropic — all current Claude models are text+image; context
  // windows vary (haiku/sonnet/opus mostly 200k, some 1M).
  { prefix: "claude-opus-4-6", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-opus-4", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-sonnet-4-5", contextTokens: 1_000_000, modalities: "text+image" },
  { prefix: "claude-sonnet-4", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-haiku-4-5", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-3-5-sonnet", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-3-5-haiku", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-3-opus", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-3-sonnet", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-3-haiku", contextTokens: 200_000, modalities: "text+image" },
  { prefix: "claude-", contextTokens: 200_000, modalities: "text+image" },

  // Llama — 3.2 is 128k, older 3.x are 8k-128k depending on variant.
  { prefix: "llama3.2", contextTokens: 128_000, modalities: "text" },
  { prefix: "llama3.1", contextTokens: 128_000, modalities: "text" },
  { prefix: "llama3", contextTokens: 8_192, modalities: "text" },

  // Qwen — 2.5 generations nominally 32k, base qwen2 also 32k but
  // different capabilities so we keep them separate entries.
  { prefix: "qwen2.5-coder", contextTokens: 32_768, modalities: "text" },
  { prefix: "qwen2.5-instruct", contextTokens: 32_768, modalities: "text" },
  { prefix: "qwen2.5", contextTokens: 32_768, modalities: "text" },
  { prefix: "qwen2", contextTokens: 32_768, modalities: "text" },

  // DeepSeek — R1 distills share tokenizer/context with their base
  // family; the 1.5B qwen-distill sits on qwen2 semantics.
  { prefix: "deepseek_r1_distill_qwen", contextTokens: 32_768, modalities: "text" },
  { prefix: "deepseek-r1", contextTokens: 64_000, modalities: "text" },

  // Mistral / Mixtral — rough defaults; refine when we actually exercise.
  { prefix: "mistral", contextTokens: 32_768, modalities: "text" },
  { prefix: "mixtral", contextTokens: 32_768, modalities: "text" },

  // Gemini (via OpenRouter). Native gemini 2.5 is 1M ctx.
  { prefix: "google/gemini-2.5", contextTokens: 1_000_000, modalities: "text+image" },
  { prefix: "google/gemini", contextTokens: 128_000, modalities: "text+image" },
];

// Pre-sorted at module load — longest prefix first so the scan can
// return on first match.
const SORTED_DEFAULTS: ModelFamilyDefault[] = [...DEFAULT_TABLE].sort(
  (a, b) => b.prefix.length - a.prefix.length,
);

/**
 * Look up family defaults for a model id. The id is the fully-qualified
 * catalogue key (e.g. `anthropic/claude-sonnet-4-6`,
 * `cortex/qwen2.5-instruct:1.5b`). The provider/ prefix is stripped
 * before matching so prefixes in the table don't need to care which
 * provider serves the family.
 *
 * Returns an empty object when no entry matches — callers decide
 * whether to leave fields undefined (most cases) or hard-fail (sizing-
 * critical paths).
 */
export function lookupModelDefaults(id: string): Pick<ModelInfo, "contextTokens" | "modalities"> {
  const slashIdx = id.indexOf("/");
  const bare = slashIdx >= 0 ? id.slice(slashIdx + 1) : id;

  for (const entry of SORTED_DEFAULTS) {
    if (bare.startsWith(entry.prefix) || id.startsWith(entry.prefix)) {
      const result: Pick<ModelInfo, "contextTokens" | "modalities"> = {};
      if (entry.contextTokens !== undefined) result.contextTokens = entry.contextTokens;
      if (entry.modalities !== undefined) result.modalities = entry.modalities;
      return result;
    }
  }

  return {};
}
