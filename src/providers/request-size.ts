/**
 * Pre-flight request-size check against a target model's context
 * window.
 *
 * A canonical request bundles system blocks + message history + tool
 * definitions into one prompt. Small local models have equally small
 * context windows — Hailo-compiled HEFs often bake in a `seq_len` of
 * 4k or 8k regardless of what the upstream model nominally supports.
 * Without a pre-flight check, a request that exceeds the window
 * reaches the provider and comes back as a cryptic "cache size was
 * reached" 500. With the check, Sycamore refuses to dispatch and
 * reports the breakdown to the operator so they can trim memory,
 * drop tools, or reroute the alias.
 *
 * Token estimation uses the chars÷4 heuristic shared with
 * `src/memory/token-estimator.ts`. Accurate enough for go/no-go
 * decisions; not accurate enough to claim otherwise in error text.
 */

import { stringifyToolResultContent } from "./content-blocks.js";
import type { CanonicalRequest, ContentBlock } from "./types.js";

const CHARS_PER_TOKEN = 4;

export interface RequestTokenEstimate {
  total: number;
  system: number;
  messages: number;
  tools: number;
}

/** Sum the text content of a canonical request, grouped by section. */
export function estimateRequestTokens(request: CanonicalRequest): RequestTokenEstimate {
  let systemChars = 0;
  for (const block of request.system) systemChars += block.text.length;

  let messagesChars = 0;
  for (const msg of request.messages) {
    if (typeof msg.content === "string") {
      messagesChars += msg.content.length;
    } else {
      for (const block of msg.content as ContentBlock[]) {
        if (block.type === "text") {
          messagesChars += block.text.length;
        } else if (block.type === "tool_use") {
          messagesChars += block.name.length + JSON.stringify(block.input).length;
        } else if (block.type === "tool_result") {
          messagesChars += stringifyToolResultContent(block.content).length;
        }
      }
    }
  }

  let toolsChars = 0;
  for (const tool of request.tools) {
    toolsChars += tool.name.length;
    toolsChars += tool.description.length;
    toolsChars += JSON.stringify(tool.input_schema).length;
  }

  const system = Math.ceil(systemChars / CHARS_PER_TOKEN);
  const messages = Math.ceil(messagesChars / CHARS_PER_TOKEN);
  const tools = Math.ceil(toolsChars / CHARS_PER_TOKEN);
  return { total: system + messages + tools, system, messages, tools };
}

/**
 * Compare a request's estimated size against a context-window budget
 * and produce a human-readable error message when it won't fit.
 * Returns undefined when the request fits OR when the budget is
 * unknown — callers treat "unknown" as "proceed, let the provider
 * decide".
 */
export function checkRequestFitsContext(
  request: CanonicalRequest,
  contextTokens: number | undefined,
): string | undefined {
  if (contextTokens === undefined) return undefined;

  const estimate = estimateRequestTokens(request);
  if (estimate.total <= contextTokens) return undefined;

  const targetId = `${request.target.provider}/${request.target.model}`;
  return (
    `Request won't fit in ${targetId}'s ${contextTokens}-token context ` +
    `window. Estimated: ~${estimate.total} tokens (system ${estimate.system}, ` +
    `messages ${estimate.messages}, tools ${estimate.tools}). ` +
    `Options: reroute the alias at a larger-context model; trim the memory ` +
    `stack (SOUL.md, long-term, short-term); drop tools this alias doesn't ` +
    `need; or override the catalogue's context_tokens for this model if the ` +
    `real limit is higher.`
  );
}
