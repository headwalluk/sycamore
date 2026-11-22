/**
 * Canonical request and response types.
 *
 * Every request builder (Flow A, B, C) produces a CanonicalRequest.
 * Every provider adapter consumes one and returns a CanonicalResponse.
 * The canonical shape is modelled on the Anthropic Messages API (the
 * reference implementation) but is provider-neutral — adapters for
 * OpenRouter, OpenAI, etc. map to/from their native formats.
 */

import type { ThinkingMode } from "./thinking.js";

// ── System blocks ─────────────────────────────────────────────────

export interface SystemBlock {
  text: string;
  cacheControl?: "ephemeral";
}

// ── Content blocks ────────────────────────────────────────────────

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

/**
 * Image content block. The canonical carrier for image bytes through
 * the request/response pipeline; provider adapters map this to and from
 * each provider's native shape.
 *
 * Bytes are carried base64-encoded so the canonical type stays JSON-
 * serialisable for capture / audit / replay. Adapters decode at the
 * wire boundary as needed.
 */
export interface ImageBlock {
  type: "image";
  /** MIME type, e.g. "image/jpeg" / "image/png" / "image/webp" / "image/gif". */
  media_type: string;
  /** Base64-encoded raw bytes. */
  data: string;
}

/**
 * Block kinds permitted inside a `ToolResultBlock.content` array.
 * Future media types (`AudioBlock`, `DocumentBlock`) extend this union
 * as they land.
 */
export type ToolResultContentBlock = TextBlock | ImageBlock;

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  /**
   * Either a plain text string (the existing simple case) or an array
   * mixing text and media blocks. Adapters handle the array form,
   * including provider-specific workarounds (e.g. OpenAI must split
   * image content out of `tool_result` into a follow-up user message —
   * see M33.5).
   */
  content: string | ToolResultContentBlock[];
  is_error?: boolean;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ImageBlock;

// ── Content block type guards ─────────────────────────────────────

export function isTextBlock(block: ContentBlock): block is TextBlock {
  return block.type === "text";
}

export function isImageBlock(block: ContentBlock): block is ImageBlock {
  return block.type === "image";
}

export function isToolUseBlock(block: ContentBlock): block is ToolUseBlock {
  return block.type === "tool_use";
}

export function isToolResultBlock(block: ContentBlock): block is ToolResultBlock {
  return block.type === "tool_result";
}

// ── Messages ──────────────────────────────────────────────────────

export interface CanonicalMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

// ── Tool schemas ──────────────────────────────────────────────────

export interface CanonicalToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  /**
   * Per-provider cache hint for this tool. When set, the provider
   * adapter (Anthropic) attaches the equivalent of
   * `cache_control: { type: "ephemeral" }` to the tool, establishing a
   * cache breakpoint that includes everything in the prompt up to and
   * including this tool. The convention is to mark the LAST tool only
   * — that single breakpoint covers the entire `tools[]` array, which
   * changes only on operator config + restart and is therefore an ideal
   * cache target. See `markLastToolForCache()` in
   * `src/providers/cache-control.ts`.
   */
  cacheControl?: "ephemeral";
}

// ── Request ───────────────────────────────────────────────────────

export interface CanonicalRequest {
  /** Resolved provider/model target (e.g., { provider: "anthropic", model: "claude-sonnet-4-6" }). */
  target: ResolvedTarget;

  /** Ordered system blocks (memory tiers, handler runbooks, etc.) with cache hints. */
  system: SystemBlock[];

  /** Conversation messages (user + assistant turns). */
  messages: CanonicalMessage[];

  /** Tool definitions available for this request. */
  tools: CanonicalToolDef[];

  /** Generation parameters. */
  maxTokens: number;
  temperature?: number;
  topP?: number;
  stopSequences?: string[];
  /**
   * Thinking hint. Unset keeps the model's default. `"minimal"` asks for as
   * little thinking as the model allows, for single-shot rewrites whose whole
   * output budget is needed for the answer. See `src/providers/thinking.ts`.
   */
  thinking?: ThinkingMode;
}

// ── Response ──────────────────────────────────────────────────────

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "stop_sequence";

export interface CanonicalUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface CanonicalResponse {
  /** Content blocks from the assistant. */
  content: ContentBlock[];

  /** Why generation stopped. */
  stopReason: StopReason | null;

  /** Token usage for cost tracking. */
  usage: CanonicalUsage;

  /** The actual model string returned by the provider. */
  model: string;

  /** The provider name (e.g., "anthropic"). */
  provider: string;
}

// ── Target resolution ─────────────────────────────────────────────

/** A fully resolved provider + model pair, ready for dispatch. */
export interface ResolvedTarget {
  provider: string;
  model: string;
}
