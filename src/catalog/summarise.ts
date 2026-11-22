/**
 * One-line index summaries for catalog entries (M49).
 *
 * A catalog index is only as good as its summaries: the agent decides whether
 * to open an entry from one line. So a summary names the concrete things the
 * entry covers (projects, systems, people, decisions) rather than describing it
 * in general terms. One small model call per entry, with minimal thinking;
 * `sycamore catalog reindex` fills in missing summaries, and the decant will
 * refresh them as it merges.
 */

import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import { THINKING_MODES } from "../providers/thinking.js";
import type { CanonicalRequest } from "../providers/types.js";
import type { CatalogEntry } from "./catalog.js";

/** Plenty for one line; a summary that needs more has gone wrong. */
const SUMMARY_MAX_TOKENS = 256;

/** Longest summary kept, in characters. Longer ones are cut at a word boundary. */
export const SUMMARY_MAX_CHARS = 200;

const SUMMARY_SYSTEM_PROMPT = `You write one-line summaries for the index of a document catalog. An AI agent reads the index to decide which documents to open, so the summary must tell it what the document covers.

Rules:
- One line, at most 25 words. No line breaks.
- Name the concrete things covered: projects, systems, tools, people, decisions, domains. "Onboarding pipeline, estate-agent data sources, CSV import, agent roles" beats "Information about the project".
- Don't repeat the title. Don't start with "This document" or "Covers".
- Plain British English. No em-dashes, no quotation marks around the summary.
- Output only the summary.`;

export interface SummariseDeps {
  aliases: AliasMap;
  modelAlias: string;
}

/** Collapse whitespace and cut to `SUMMARY_MAX_CHARS` at a word boundary. */
export function cleanSummary(raw: string): string {
  const oneLine = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“]+|["'”]+$/g, "")
    .trim();
  if (oneLine.length <= SUMMARY_MAX_CHARS) return oneLine;
  const cut = oneLine.slice(0, SUMMARY_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * Ask the model for an entry's one-line summary. Throws when the provider is
 * missing, the call fails, or the reply is empty or cut off; the caller decides
 * whether to carry on with other entries.
 */
export async function summariseEntry(entry: CatalogEntry, deps: SummariseDeps): Promise<string> {
  const resolved = resolveAlias(deps.modelAlias, deps.aliases);
  const provider = getProvider(resolved.target.provider);
  if (!provider) {
    throw new Error(`no provider "${resolved.target.provider}" for alias "${deps.modelAlias}"`);
  }

  const request: CanonicalRequest = {
    target: resolved.target,
    system: [{ text: SUMMARY_SYSTEM_PROMPT }],
    messages: [{ role: "user", content: `Title: ${entry.title}\n\n${entry.body}` }],
    tools: [],
    maxTokens: SUMMARY_MAX_TOKENS,
    thinking: THINKING_MODES.minimal,
  };

  const response = await provider.send(request);
  if (response.stopReason === "max_tokens") {
    throw new Error(`summary for "${entry.slug}" was cut off at ${SUMMARY_MAX_TOKENS} tokens`);
  }
  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join(" ");
  const summary = cleanSummary(text);
  if (summary.length === 0) {
    throw new Error(`the model returned an empty summary for "${entry.slug}"`);
  }
  return summary;
}
