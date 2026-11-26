/**
 * Helper stdout-envelope parser (M33.9).
 *
 * A helper invoked via `shell_exec` may opt into returning structured
 * media content by emitting a single JSON object on stdout:
 *
 *   { "_sycamore_content": [ ...ToolResultContentBlock ] }
 *
 * When stdout parses as exactly that shape, `shell_exec` adopts the
 * array as `ToolResult.contentBlocks` so adapters can pass image
 * bytes through natively. Anything that doesn't match — plain text,
 * non-JSON, JSON of the wrong shape, unknown block types, missing
 * fields — falls back silently to the existing plain-string-content
 * path. Helpers that don't speak the envelope keep working unchanged.
 *
 * Strict rules:
 *  - stdout parses as JSON,
 *  - top-level value is a plain object,
 *  - the object has **exactly one** own key, equal to `_sycamore_content`,
 *  - the value is an array,
 *  - every entry is a recognised `TextBlock` or `ImageBlock` with all
 *    required fields of the expected types.
 *
 * The marker key is deliberately unusual (`_sycamore_content`) so
 * false-positive collisions with "normal" helper output are
 * effectively zero.
 */

import type { ImageBlock, TextBlock, ToolResultContentBlock } from "../../providers/types.js";
import { rethrowUnlessSyntaxError } from "../../lib/expected-errors.js";

const ENVELOPE_KEY = "_sycamore_content";

/**
 * Attempt to recognise the `_sycamore_content` envelope on a helper's
 * stdout. Returns the validated content blocks on success, `undefined`
 * on any failure (so the caller can fall back to plain string content).
 */
export function parseStdoutEnvelope(stdout: string): ToolResultContentBlock[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    rethrowUnlessSyntaxError(error);
    return undefined;
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }

  const keys = Object.keys(parsed as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== ENVELOPE_KEY) {
    return undefined;
  }

  const raw = (parsed as Record<string, unknown>)[ENVELOPE_KEY];
  if (!Array.isArray(raw)) {
    return undefined;
  }

  const blocks: ToolResultContentBlock[] = [];
  for (const entry of raw) {
    const block = validateContentBlock(entry);
    if (!block) {
      return undefined;
    }
    blocks.push(block);
  }
  return blocks;
}

function validateContentBlock(entry: unknown): ToolResultContentBlock | undefined {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const obj = entry as Record<string, unknown>;

  if (obj.type === "text") {
    if (typeof obj.text !== "string") return undefined;
    const block: TextBlock = { type: "text", text: obj.text };
    return block;
  }

  if (obj.type === "image") {
    if (typeof obj.media_type !== "string" || typeof obj.data !== "string") {
      return undefined;
    }
    const block: ImageBlock = { type: "image", media_type: obj.media_type, data: obj.data };
    return block;
  }

  return undefined;
}
