/**
 * Runtime helpers for canonical content blocks (M33).
 *
 * Type guards (`isTextBlock`, `isImageBlock`, …) live next to the type
 * definitions in `types.ts`. This file holds the narrowing helpers used
 * by provider adapters and the compression layer while the array form
 * of `ToolResultBlock.content` is being rolled out across sites.
 */

import { log } from "../lib/log.js";
import type { ImageBlock, ToolResultContentBlock } from "./types.js";

/**
 * Render an `ImageBlock` as a sized text placeholder of the form
 * `[image: <media_type>, <NB>]` (size approximated from the base64
 * length).
 *
 * Used wherever an adapter or summariser needs to flatten an image
 * into text rather than send its bytes — LocalProvider's stub, the
 * compression layer's consolidated form, and the `stringifyToolResultContent`
 * fallback below. Keeps the placeholder format identical across sites,
 * so a future grep for `[image:` finds every place bytes were elided.
 */
export function renderImagePlaceholder(block: ImageBlock): string {
  const sizeKb = Math.round((block.data.length * 0.75) / 1024);
  return `[image: ${block.media_type}, ${sizeKb} KB]`;
}

/**
 * Render a `ToolResultBlock.content` value (string or mixed text+media
 * array) into a plain string.
 *
 * Used during M33.1 as the uniform fallback at every site that hasn't
 * yet implemented media-aware handling. Media blocks become placeholders
 * (`[image: <media_type>, <NB>]`); text blocks pass through verbatim.
 *
 * Successor milestones replace site-specific calls with provider-correct
 * handling:
 *
 *   - M33.4 — Anthropic adapter emits `{type: "image", source: ...}`
 *     inside `tool_result.content` natively.
 *   - M33.5 — OpenAI / OpenRouter adapter splits image content out into
 *     a follow-up user message (the wire format requires it).
 *   - M33.6 — LocalProvider keeps the placeholder shape forever.
 *   - M33.7 — Compression layer renders its own context-appropriate
 *     summary (likely the same placeholder, but flagged).
 */
export function stringifyToolResultContent(content: string | ToolResultContentBlock[]): string {
  if (typeof content === "string") return content;

  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(renderImagePlaceholder(block));
    }
  }

  log.debug("stringifyToolResultContent: rendered array form as text", {
    blockCount: content.length,
  });

  return parts.join("\n");
}
