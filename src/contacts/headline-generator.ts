/**
 * Contact-headline generator.
 *
 * Produces the one-line summary that lands in `metadata.headline` for
 * each contact. Used by:
 *   - The dream cycle's headline-regen step (`runDream` in
 *     `src/memory/dream-executor.ts`), which sweeps stale or missing
 *     headlines once a day.
 *   - The roster builder's just-in-time path
 *     (`src/contacts/roster.ts`), which catches contacts whose
 *     headline was NULL'd by an agent-driven bio mutation and fills
 *     it in on the next chat request.
 *
 * The headline is the agent's lightweight awareness of "who is this
 * person?" — injected into every Flow A request alongside the
 * principal-bio and directory-hint blocks. Keeping it short (≤80
 * chars) means dozens of contacts can ride along without busting the
 * prefix cache or the operator's token budget; if the agent needs the
 * full picture it reaches for `contact_show` (or the eventual
 * `contact_search`).
 *
 * Failures (LLM down, rate-limited, malformed response) propagate via
 * a thrown error. Callers decide whether to log-and-skip (the dream
 * sweep's per-contact loop) or surface to the operator (a future
 * admin-CLI invocation).
 */

import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import { THINKING_MODES } from "../providers/thinking.js";
import type { CanonicalRequest } from "../providers/types.js";

/** Hard cap on the headline length. Trims, doesn't reject. */
const HEADLINE_MAX_CHARS = 120;

/** Token budget for the LLM call — small, since the output is one line. */
const HEADLINE_MAX_TOKENS = 120;

/** Temperature for headline generation — low, since we want stable summaries. */
const HEADLINE_TEMPERATURE = 0.2;

const SYSTEM_PROMPT = `You write a single-line summary describing a person from their bio.

Format: "<Name> — <short relationship/role>"

Rules:
- Output exactly one line, no preface, no trailing newline, no markdown formatting.
- Keep it under 80 characters where possible (a hard cap of 120 will truncate).
- Lead with the person's name as it appears in the bio.
- The dash is a literal em-dash or en-dash (— or –), surrounded by spaces.
- Capture the most useful piece of context the agent should know first. Examples:
  - "Elliot Cooke — Paul's business partner at Headwall"
  - "Sarah Lin — Paul's GP at the Bridgewater practice"
  - "Tom Yates — Paul's brother-in-law, lives in Manchester"
- If the bio is sparse, summarise what's there honestly. Do not invent details.
- No commentary, no quotes, no "here is the summary:" framing. Just the line.`;

export interface HeadlineGeneratorDeps {
  aliases: AliasMap;
  /** Model alias to resolve; mirrors the dream config's `modelAlias`. */
  modelAlias: string;
}

export interface HeadlineGeneratorInput {
  displayName: string;
  bio: string;
}

/**
 * Generate a one-line headline for a contact. Returns the trimmed,
 * length-capped line. Throws on provider/model errors so the caller
 * can decide whether to retry, skip, or surface.
 */
export async function generateContactHeadline(
  deps: HeadlineGeneratorDeps,
  input: HeadlineGeneratorInput,
): Promise<string> {
  const resolved = resolveAlias(deps.modelAlias, deps.aliases);
  const provider = getProvider(resolved.target.provider);
  if (!provider) {
    throw new Error(
      `headline-generator: provider not registered for alias "${deps.modelAlias}" ` +
        `(target: ${resolved.target.provider}/${resolved.target.model})`,
    );
  }

  const userMessage = `Display name: ${input.displayName}\n\n` + `Bio:\n\n${input.bio.trim()}`;

  const request: CanonicalRequest = {
    target: resolved.target,
    system: [{ text: SYSTEM_PROMPT }],
    messages: [{ role: "user", content: userMessage }],
    tools: [],
    maxTokens: HEADLINE_MAX_TOKENS,
    temperature: HEADLINE_TEMPERATURE,
    thinking: THINKING_MODES.minimal,
  };

  const response = await provider.send(request);
  const textBlocks = response.content.filter((b) => b.type === "text");
  const raw = textBlocks
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
    .trim();

  if (raw.length === 0) {
    throw new Error(`headline-generator: model returned empty content for "${input.displayName}"`);
  }

  // Models occasionally surround the line with quotes or add a
  // trailing period despite the prompt. Strip the most common offenders
  // before length-capping; leave the substantive content alone.
  const cleaned = raw
    .replace(/^["'`“‘]+|["'`”’]+$/g, "")
    .replace(/[\r\n]+/g, " ")
    .trim();

  if (cleaned.length <= HEADLINE_MAX_CHARS) return cleaned;
  // Truncate on a word boundary where possible to avoid mid-word chops.
  const cutoff = cleaned.lastIndexOf(" ", HEADLINE_MAX_CHARS - 1);
  return (cutoff > 0 ? cleaned.slice(0, cutoff) : cleaned.slice(0, HEADLINE_MAX_CHARS)).trimEnd();
}
