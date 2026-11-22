/**
 * Consolidation prompt loader and turn formatter.
 *
 * Loads the consolidation system prompt from a strategy's prompt
 * template file and formats conversation turns into the user message
 * for the consolidation LLM call.
 */

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContentBlock } from "../providers/types.js";
import { buildPromptTimeVars, formatIsoAsLocal } from "../lib/local-time.js";
import { renderImagePlaceholder, stringifyToolResultContent } from "../providers/content-blocks.js";

// ── Types ────────────────────────────────────────────────────────

/** A turn as loaded from the database for consolidation. */
export interface ConsolidationTurn {
  sequence: number;
  trigger: string; // JSON trigger object
  assistant_blocks: string; // JSON array of ContentBlock
  tool_results: string; // JSON array of ContentBlock
  created_at: string;
  completed_at: string | null;
}

// ── Prompt loading ───────────────────────────────────────────────

const STRATEGY_DIR = join(dirname(fileURLToPath(import.meta.url)), "strategies");

/**
 * Load a strategy's prompt template from its directory and apply
 * variable substitutions.
 *
 * Template variables use {{name}} syntax. Standard local-time variables
 * ({{current_date}}, {{current_datetime}}, {{timezone}}, {{utc_offset}})
 * are injected automatically; per-call variables override them.
 */
export function loadConsolidationPrompt(
  strategyName: string,
  promptFile: string,
  variables: Record<string, string> = {},
): string {
  const promptPath = join(STRATEGY_DIR, strategyName, promptFile);
  let template = readFileSync(promptPath, "utf-8");

  const merged: Record<string, string> = { ...buildPromptTimeVars(), ...variables };
  for (const [key, value] of Object.entries(merged)) {
    template = template.replace(new RegExp(`\\{\\{${key}\\}\\}`, "g"), value);
  }

  return template.trim();
}

/**
 * Build the system prompt for conversation → short-term consolidation.
 * Local-time variables (date, datetime, timezone, utc_offset) are
 * injected automatically — see {@link loadConsolidationPrompt}.
 */
export function buildConsolidationSystemPrompt(strategyName: string): string {
  return loadConsolidationPrompt(strategyName, "consolidation-prompt.md");
}

// ── User message (the turns to consolidate) ──────────────────────

/**
 * Format a batch of turns into the user message for the consolidation
 * LLM call. Each turn is rendered as a readable block showing the
 * user message, assistant response, and any tool interactions.
 */
export function formatTurnsForConsolidation(turns: ConsolidationTurn[]): string {
  const blocks: string[] = [];

  for (const turn of turns) {
    const parts: string[] = [];

    // Timestamp — rendered in the operator's local timezone so the LLM
    // doesn't have to translate UTC when emitting absolute dates/times.
    parts.push(`--- Turn ${turn.sequence} (${formatIsoAsLocal(turn.created_at)}) ---`);

    // User message (from trigger).
    const trigger = JSON.parse(turn.trigger) as {
      kind: string;
      text?: string;
      prompt?: string;
      contentBlocks?: ContentBlock[];
    };
    if (trigger.text) {
      parts.push(`User: ${trigger.text}`);
    } else if (trigger.kind === "program" && trigger.prompt) {
      // Program prompts are shown in full (M50): in the inner monologue they
      // carry the notes the agent left itself, which are the point.
      parts.push(`Program prompt: ${trigger.prompt}`);
    } else {
      parts.push(`[${trigger.kind} trigger]`);
    }
    // M33.8b: surface image attachments to the consolidation LLM as
    // placeholder lines so dreams about image-bearing chats don't lose
    // the "operator showed an image" beat. Bytes never reach the
    // summariser — the same placeholder form the compressor sees.
    if (trigger.contentBlocks && trigger.contentBlocks.length > 0) {
      for (const block of trigger.contentBlocks) {
        if (block.type === "image") {
          parts.push(`User attached: ${renderImagePlaceholder(block)}`);
        }
      }
    }

    // Assistant response.
    const assistantBlocks = JSON.parse(turn.assistant_blocks) as ContentBlock[];
    const toolResults = JSON.parse(turn.tool_results) as ContentBlock[];

    for (const block of assistantBlocks) {
      if (block.type === "text") {
        parts.push(`Assistant: ${block.text}`);
      } else if (block.type === "tool_use") {
        const inputPreview = JSON.stringify(block.input);
        const truncated =
          inputPreview.length > 200 ? inputPreview.slice(0, 200) + "..." : inputPreview;
        parts.push(`Assistant called tool: ${block.name}(${truncated})`);
      }
    }

    // Tool results.
    for (const block of toolResults) {
      if (block.type === "tool_result") {
        const content = stringifyToolResultContent(block.content);
        const truncated = content.length > 300 ? content.slice(0, 300) + "...[truncated]" : content;
        parts.push(`Tool result: ${truncated}`);
      }
    }

    blocks.push(parts.join("\n"));
  }

  return blocks.join("\n\n");
}
