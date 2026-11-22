/**
 * standard-2026-04 — per-turn compression.
 *
 * Implements compressTurn() for the standard strategy. Given a turn id,
 * examines the raw trigger / assistant_blocks / tool_results columns,
 * decides which fields exceed their configured thresholds, and asks
 * the compression LLM alias to summarise each eligible field in turn.
 *
 * The caller (the compression sweep) is responsible for persisting the
 * results and updating `compressed_at` / `compression_attempts`.
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Knex } from "knex";
import { log } from "../../../lib/log.js";
import { resolveAlias, type AliasMap } from "../../../providers/aliases.js";
import { getProvider } from "../../../providers/base.js";
import {
  renderImagePlaceholder,
  stringifyToolResultContent,
} from "../../../providers/content-blocks.js";
import { THINKING_MODES } from "../../../providers/thinking.js";
import type { CanonicalRequest, ContentBlock } from "../../../providers/types.js";
import { estimateTokens } from "../../token-estimator.js";
import type { TurnCompressionResult } from "../../types.js";
import { buildPromptTimeVars } from "../../../lib/local-time.js";

// ── Config ────────────────────────────────────────────────────────

export interface FieldCompressionConfig {
  enabled: boolean;
  thresholdTokens: number;
}

export interface StandardCompressionConfig {
  trigger: FieldCompressionConfig;
  assistantBlocks: FieldCompressionConfig;
  toolResults: FieldCompressionConfig;
  maxAttempts: number;
  modelAlias: string;
  temperature: number;
  maxOutputTokens: number;
}

export const DEFAULT_COMPRESSION_CONFIG: StandardCompressionConfig = {
  trigger: { enabled: false, thresholdTokens: 2000 },
  assistantBlocks: { enabled: true, thresholdTokens: 1000 },
  toolResults: { enabled: true, thresholdTokens: 500 },
  maxAttempts: 3,
  modelAlias: "fast",
  temperature: 0.2,
  maxOutputTokens: 2048,
};

export interface CompressionDeps {
  db: Knex;
  aliases: AliasMap;
}

// ── Prompt loading ────────────────────────────────────────────────

const STRATEGY_DIR = dirname(fileURLToPath(import.meta.url));

function loadPrompt(file: string): string {
  let raw = readFileSync(join(STRATEGY_DIR, file), "utf-8");
  for (const [key, value] of Object.entries(buildPromptTimeVars())) {
    raw = raw.replace(new RegExp(`\\{\\{${key}\\}\\}`, "g"), value);
  }
  return raw.trim();
}

// ── Field sizing helpers ──────────────────────────────────────────

/** Exported for unit testing — not part of compression's public API. */
export function triggerTokens(triggerJson: string): number {
  const trigger = JSON.parse(triggerJson) as { text?: string; contentBlocks?: ContentBlock[] };
  const parts: string[] = [];
  if (trigger.text) parts.push(trigger.text);
  // M33.8b: image attachments contribute placeholder-text token cost,
  // matching blocksTokens() below. The compression threshold check is
  // "is this field big enough to be worth summarising?" — image bytes
  // never reach the compressor LLM (renderTriggerForPrompt replaces
  // them with placeholders), so we size on the placeholder, not bytes.
  if (trigger.contentBlocks) {
    for (const b of trigger.contentBlocks) {
      if (b.type === "image") parts.push(renderImagePlaceholder(b));
    }
  }
  return estimateTokens(parts.join(""));
}

/** Exported for unit testing — not part of compression's public API. */
export function blocksTokens(blocksJson: string): number {
  const blocks = JSON.parse(blocksJson) as ContentBlock[];
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "text") parts.push(b.text);
    else if (b.type === "tool_use") parts.push(b.name, JSON.stringify(b.input));
    else if (b.type === "tool_result") parts.push(stringifyToolResultContent(b.content));
    else if (b.type === "image") parts.push(renderImagePlaceholder(b));
    // Images contribute placeholder-text tokens to the size estimate
    // rather than their (provider-specific) wire-format token cost.
    // The threshold check is "is this field big enough to be worth
    // summarising?" — the post-compression form is text-with-placeholders
    // anyway, and Layer 1 (Anthropic prompt caching, M33.4) handles the
    // wire-format cost of image bytes that survive to dispatch.
  }
  return estimateTokens(parts.join(""));
}

// ── Field rendering for the compressor ────────────────────────────

/** Exported for unit testing — not part of compression's public API. */
export function renderTriggerForPrompt(triggerJson: string): string {
  const trigger = JSON.parse(triggerJson) as { text?: string; contentBlocks?: ContentBlock[] };
  const parts: string[] = [];
  if (trigger.text) parts.push(trigger.text);
  // M33.8b: substitute image placeholders for any attached images so
  // the compressor LLM sees a faithful record of what the operator
  // attached without ever receiving the bytes.
  if (trigger.contentBlocks) {
    for (const b of trigger.contentBlocks) {
      if (b.type === "image") parts.push(renderImagePlaceholder(b));
    }
  }
  return parts.join("\n\n");
}

/** Exported for unit testing — not part of compression's public API. */
export function renderAssistantForPrompt(blocksJson: string): string {
  const blocks = JSON.parse(blocksJson) as ContentBlock[];
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "text") {
      parts.push(b.text);
    } else if (b.type === "tool_use") {
      parts.push(`[tool_use ${b.name}(${JSON.stringify(b.input)})]`);
    } else if (b.type === "image") {
      // No v1 provider adapter emits assistant-side image content, but
      // the canonical type permits it (forward-compat for in-stream
      // generation, e.g. Gemini 2.5 Flash). Render as a placeholder so
      // the compressor's input stays consistent with the tool_result
      // path; if a future adapter ever feeds an image into an assistant
      // turn, it doesn't get silently dropped here.
      parts.push(renderImagePlaceholder(b));
    }
  }
  return parts.join("\n\n");
}

/** Exported for unit testing — not part of compression's public API. */
export function renderToolResultsForPrompt(resultsJson: string): string {
  const results = JSON.parse(resultsJson) as ContentBlock[];
  const parts: string[] = [];
  for (const r of results) {
    if (r.type === "tool_result") {
      // stringifyToolResultContent renders the string form verbatim and
      // expands the array form to text + image placeholders. The
      // compressor LLM sees placeholder text, never raw bytes — its
      // summary preserves the placeholder concept in the consolidated
      // short-term form (Layer 3 of the compression strategy).
      parts.push(stringifyToolResultContent(r.content));
    }
  }
  return parts.join("\n\n---\n\n");
}

// ── LLM call ──────────────────────────────────────────────────────

async function runCompressor(
  deps: CompressionDeps,
  config: StandardCompressionConfig,
  systemPrompt: string,
  input: string,
): Promise<string> {
  const resolved = resolveAlias(config.modelAlias, deps.aliases);
  const provider = getProvider(resolved.target.provider);
  if (!provider) {
    throw new Error(
      `compression: provider not found for alias "${config.modelAlias}" (${resolved.target.provider})`,
    );
  }

  const request: CanonicalRequest = {
    target: resolved.target,
    system: [{ text: systemPrompt }],
    messages: [{ role: "user", content: input }],
    tools: [],
    maxTokens: config.maxOutputTokens,
    temperature: config.temperature,
    thinking: THINKING_MODES.minimal,
  };

  const response = await provider.send(request);
  const textBlocks = response.content.filter((b) => b.type === "text");
  const text = textBlocks
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("\n\n")
    .trim();

  if (text.length === 0) {
    throw new Error("compression: LLM returned empty response");
  }

  return text;
}

// ── compressTurn ──────────────────────────────────────────────────

export async function compressTurnForStandardStrategy(
  deps: CompressionDeps,
  config: StandardCompressionConfig,
  turnId: string,
): Promise<TurnCompressionResult> {
  const turn = (await deps
    .db("turns")
    .where("id", turnId)
    .first(
      "id",
      "trigger",
      "assistant_blocks",
      "tool_results",
      "trigger_summary",
      "assistant_blocks_summary",
      "tool_results_summary",
    )) as
    | {
        id: string;
        trigger: string;
        assistant_blocks: string;
        tool_results: string;
        trigger_summary: string | null;
        assistant_blocks_summary: string | null;
        tool_results_summary: string | null;
      }
    | undefined;

  if (!turn) {
    throw new Error(`compression: turn ${turnId} not found`);
  }

  const result: TurnCompressionResult = {};

  // Trigger
  if (
    config.trigger.enabled &&
    turn.trigger_summary === null &&
    triggerTokens(turn.trigger) > config.trigger.thresholdTokens
  ) {
    const input = renderTriggerForPrompt(turn.trigger);
    if (input.length > 0) {
      const prompt = loadPrompt("compression-trigger-prompt.md");
      result.triggerSummary = await runCompressor(deps, config, prompt, input);
    }
  }

  // Assistant blocks
  if (
    config.assistantBlocks.enabled &&
    turn.assistant_blocks_summary === null &&
    blocksTokens(turn.assistant_blocks) > config.assistantBlocks.thresholdTokens
  ) {
    const input = renderAssistantForPrompt(turn.assistant_blocks);
    if (input.length > 0) {
      const prompt = loadPrompt("compression-assistant-prompt.md");
      result.assistantBlocksSummary = await runCompressor(deps, config, prompt, input);
    }
  }

  // Tool results
  if (
    config.toolResults.enabled &&
    turn.tool_results_summary === null &&
    blocksTokens(turn.tool_results) > config.toolResults.thresholdTokens
  ) {
    const input = renderToolResultsForPrompt(turn.tool_results);
    if (input.length > 0) {
      const prompt = loadPrompt("compression-tool-results-prompt.md");
      result.toolResultsSummary = await runCompressor(deps, config, prompt, input);
    }
  }

  const fieldCount =
    (result.triggerSummary ? 1 : 0) +
    (result.assistantBlocksSummary ? 1 : 0) +
    (result.toolResultsSummary ? 1 : 0);

  if (fieldCount > 0) {
    log.debug("turn compressed", { turnId, fields: fieldCount });
  }

  return result;
}
