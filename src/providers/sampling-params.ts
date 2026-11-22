/**
 * Sampling-parameter compatibility per model family.
 *
 * Anthropic deprecated the sampling parameters (`temperature`, `top_p`,
 * `top_k`) on Claude Opus 4.7 and later, and across the whole Claude 5
 * generation. Sending a non-default value returns a 400 error; the
 * guidance is to omit them and steer the model with prompting instead.
 * See https://platform.claude.com/docs/en/about-claude/model-deprecations
 *
 * A note on what's on this list and why. The deprecation page is a
 * withdrawal log — it records params being *removed* from models that
 * previously honoured them, so it only names the transition cases
 * (Opus 4.7, Opus 4.8, Sonnet 5). Claude 5-generation models that were
 * *born* rejecting these params (Fable 5, Haiku 5.5, and future Claude 5
 * releases) never appear there because there was nothing to deprecate —
 * but they reject the params all the same. So we track the actual rule
 * (Opus 4.7+ and every Claude 5 family: Sonnet, Opus, Haiku, Fable, Mythos), not just the models the page lists.
 *
 * The risk is deliberately asymmetric: including a model that actually
 * accepts the params only forgoes temperature tuning (Anthropic's own
 * advice is "omit and prompt", so omitting never breaks a request),
 * whereas omitting a model that rejects them is a hard 400. When in
 * doubt about a new Claude 5 model, it belongs here.
 *
 * This is deliberately a flat substring list, not a per-parameter
 * capability schema. With a single param-family to model, a full
 * capability map would be guessing at a shape we don't yet need. When
 * the next model-parameter divergence lands (e.g. as OpenAI/Gemini
 * connectors arrive), promote this to a richer per-model map — this
 * list is the first row of that future table, not a throwaway.
 */

/**
 * Model-name substrings whose families reject non-default sampling
 * parameters. Matched case-insensitively against the resolved model id
 * (the part after `provider/`, e.g. `claude-opus-4-8`).
 *
 * Note the `-5` entries are hyphen-anchored family names (`sonnet-5`,
 * `fable-5`), never a bare `-5` — a bare match would wrongly catch
 * `claude-sonnet-4-5` / `claude-opus-4-5`, which are Claude 4 models
 * that still honour the params.
 */
export const MODELS_WITHOUT_SAMPLING_PARAMS: readonly string[] = [
  "opus-4-7",
  "opus-4-8",
  "sonnet-5",
  "opus-5",
  "haiku-5",
  "fable-5",
  "mythos-5",
];

/**
 * Whether the given model rejects `temperature` / `top_p` / `top_k`.
 * When true, callers must omit those parameters from the request rather
 * than send them, or the provider API returns a 400.
 */
export function dropsSamplingParams(model: string): boolean {
  const normalized = model.toLowerCase();
  return MODELS_WITHOUT_SAMPLING_PARAMS.some((family) => normalized.includes(family));
}
