/**
 * Shared canonical ↔ OpenAI-format mapping functions.
 *
 * Used by OpenRouterProvider (and the future OpenAIProvider) to convert
 * between Sycamore's Anthropic-modelled canonical types and the
 * OpenAI chat completions wire format.
 *
 * All functions are pure data transformations — no I/O, no side effects.
 */

import { log } from "../lib/log.js";
import type {
  CanonicalMessage,
  CanonicalToolDef,
  CanonicalUsage,
  ContentBlock,
  ImageBlock,
  StopReason,
  SystemBlock,
  ToolResultContentBlock,
} from "./types.js";

// ── OpenAI wire types ────────────────────────────────────────────

export interface OpenAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/**
 * OpenAI's user-message content parts. The wire format supports text +
 * image_url (data: URIs or hosted URLs). Used for both top-level user
 * attachments (chat-attach, M33.8) and the follow-up user messages
 * emitted when a `tool_result` carries images (M33.5).
 */
export interface OpenAITextPart {
  type: "text";
  text: string;
}

export interface OpenAIImagePart {
  type: "image_url";
  image_url: { url: string };
}

export type OpenAIContentPart = OpenAITextPart | OpenAIImagePart;

export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  /**
   * String for the simple text-only case; `null` for assistant messages
   * that emit only tool_calls; `OpenAIContentPart[]` for user messages
   * carrying images (top-level attachments or the follow-up message
   * after an image-bearing tool_result). `tool` messages must always
   * carry a string — the OpenAI wire format does not accept multipart
   * content for `tool` responses, which is the load-bearing reason this
   * adapter has to split image-bearing tool_results into a follow-up
   * user message in the first place.
   */
  content: string | null | OpenAIContentPart[];
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface OpenAIToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAIResponseMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: OpenAIToolCall[];
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
}

export interface OpenAIChatCompletion {
  id: string;
  model: string;
  choices: Array<{
    index: number;
    message: OpenAIResponseMessage;
    finish_reason: string;
  }>;
  /**
   * Token usage. Optional at runtime: some OpenRouter-fronted models omit it
   * entirely (or send `null`), so callers must not assume it's present — a
   * missing usage block is a benign accounting gap, not a failed turn.
   */
  usage?: OpenAIUsage | null;
}

// ── Request mapping ──────────────────────────────────────────────

/**
 * Flatten system blocks into a single string for the OpenAI system message.
 * Cache-control hints are silently dropped (OpenRouter does auto prefix caching).
 */
export function flattenSystemBlocks(blocks: SystemBlock[]): string {
  return blocks.map((b) => b.text).join("\n\n");
}

/** Render an `ImageBlock` as an OpenAI `image_url` content part. */
function imagePart(block: ImageBlock): OpenAIImagePart {
  return {
    type: "image_url",
    image_url: { url: `data:${block.media_type};base64,${block.data}` },
  };
}

/**
 * Split a `ToolResultBlock.content` value (string or
 * `ToolResultContentBlock[]`) into a plain text part and a list of any
 * image blocks. Used by the user-message mapper to render the text into
 * the OpenAI `tool` message's `content` and emit each image as a
 * follow-up `user` message immediately afterwards — OpenAI's wire
 * format does not accept image content inside `tool` messages.
 */
function splitToolResultContent(content: string | ToolResultContentBlock[]): {
  text: string;
  images: ImageBlock[];
} {
  if (typeof content === "string") return { text: content, images: [] };

  const textParts: string[] = [];
  const images: ImageBlock[] = [];
  for (const block of content) {
    if (block.type === "text") textParts.push(block.text);
    else if (block.type === "image") images.push(block);
  }
  return { text: textParts.join("\n"), images };
}

/**
 * Map canonical messages to OpenAI-format messages.
 *
 * Two structural transforms happen here that the canonical type doesn't
 * have to know about:
 *
 *   - A single canonical user message with multiple ToolResultBlocks
 *     becomes multiple OpenAI messages (one `role: "tool"` per result).
 *   - When a canonical ToolResultBlock carries image content, the image
 *     CANNOT ride in the `tool` message (OpenAI's wire format is
 *     text-only there). The adapter emits the tool message with text +
 *     a "[Attached: N images — see following user message.]" note, and
 *     then emits a follow-up `user` message containing the image_url
 *     parts. Top-level user-message ImageBlocks (chat-attach path,
 *     M33.8) ride as content parts on the user message itself — no
 *     splitting required.
 */
export function mapMessagesToOpenAI(messages: CanonicalMessage[]): OpenAIMessage[] {
  const result: OpenAIMessage[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        result.push({ role: "assistant", content: msg.content });
        continue;
      }

      // ContentBlock[] — merge text into content, tool_use into tool_calls.
      const textParts: string[] = [];
      const toolCalls: OpenAIToolCall[] = [];

      for (const block of msg.content) {
        switch (block.type) {
          case "text":
            textParts.push(block.text);
            break;
          case "tool_use":
            toolCalls.push({
              id: block.id,
              type: "function",
              function: {
                name: block.name,
                arguments: JSON.stringify(block.input),
              },
            });
            break;
          case "tool_result":
            log.warn(
              "tool_result in assistant message is a canonical invariant violation, skipping",
            );
            break;
          case "image":
            log.warn("image in assistant message is not yet supported, skipping", {
              media_type: block.media_type,
            });
            break;
        }
      }

      const mapped: OpenAIMessage = {
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("\n") : null,
      };
      if (toolCalls.length > 0) {
        mapped.tool_calls = toolCalls;
      }
      result.push(mapped);
    } else {
      // role === "user"
      if (typeof msg.content === "string") {
        result.push({ role: "user", content: msg.content });
        continue;
      }

      // ContentBlock[] — split tool results, text, and images.
      const userParts: OpenAIContentPart[] = []; // top-level operator text + image attachments, in order.
      const toolImageQueue: OpenAIImagePart[] = []; // images extracted from any tool_result blocks in this turn.

      for (const block of msg.content) {
        switch (block.type) {
          case "text":
            userParts.push({ type: "text", text: block.text });
            break;
          case "image":
            userParts.push(imagePart(block));
            break;
          case "tool_result": {
            const { text, images } = splitToolResultContent(block.content);
            const note =
              images.length > 0
                ? `${text ? "\n\n" : ""}[Attached: ${images.length} image${images.length === 1 ? "" : "s"} — see following user message.]`
                : "";
            result.push({
              role: "tool",
              tool_call_id: block.tool_use_id,
              content: text + note,
            });
            for (const img of images) toolImageQueue.push(imagePart(img));
            break;
          }
          case "tool_use":
            log.warn("tool_use in user message is a canonical invariant violation, skipping");
            break;
        }
      }

      // Emit the follow-up user message for tool_result images (if any).
      // Bundles every image from this round's tool_results into a single
      // user message; each tool message's note attributes how many came
      // from it. Avoids the `tool, user, tool, user` interleaving question
      // (OpenAI requires all tool messages for a given tool_calls round
      // to be contiguous; inserting a user message between them isn't
      // permitted).
      if (toolImageQueue.length > 0) {
        result.push({ role: "user", content: toolImageQueue });
      }

      // Emit the operator user message (text + any top-level image attachments).
      // Preserve canonical order via the userParts array. Use the simple
      // string form when there are no images — that's the legacy shape and
      // keeps existing test expectations stable.
      if (userParts.length > 0) {
        const hasImage = userParts.some((p) => p.type === "image_url");
        if (hasImage) {
          result.push({ role: "user", content: userParts });
        } else {
          result.push({
            role: "user",
            content: userParts.map((p) => (p as OpenAITextPart).text).join("\n"),
          });
        }
      }
    }
  }

  return result;
}

/**
 * Wrap canonical tool definitions in the OpenAI function-calling envelope.
 */
export function mapToolDefs(tools: CanonicalToolDef[]): OpenAIToolDef[] {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

// ── Response mapping ─────────────────────────────────────────────

const FINISH_REASON_MAP: Record<string, StopReason> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  length: "max_tokens",
};

/**
 * Map an OpenAI chat completion response back to canonical content blocks
 * and stop reason.
 */
export function mapOpenAIResponse(completion: OpenAIChatCompletion): {
  content: ContentBlock[];
  stopReason: StopReason | null;
} {
  if (completion.choices.length === 0) {
    throw new Error("OpenAI-format response contained no choices");
  }

  const choice = completion.choices[0];
  const content: ContentBlock[] = [];

  if (choice.message.content) {
    content.push({ type: "text", text: choice.message.content });
  }

  if (choice.message.tool_calls) {
    for (const tc of choice.message.tool_calls) {
      let input: unknown;
      try {
        input = JSON.parse(tc.function.arguments);
      } catch (error) {
        log.warn("failed to parse tool call arguments as JSON, passing raw string", {
          toolCallId: tc.id,
          name: tc.function.name,
          error,
        });
        input = tc.function.arguments;
      }

      content.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input,
      });
    }
  }

  const stopReason = FINISH_REASON_MAP[choice.finish_reason] ?? null;

  return { content, stopReason };
}

/**
 * Map OpenAI usage to canonical usage. No cache token fields —
 * OpenRouter doesn't report them in a standardised way.
 *
 * Tolerates a missing usage object (or missing fields): some OpenRouter-fronted
 * models return no usage block, and losing token accounting for a turn must
 * never crash an otherwise-successful turn. Absent counts map to 0.
 */
export function mapOpenAIUsage(usage: OpenAIUsage | undefined | null): CanonicalUsage {
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
  };
}
