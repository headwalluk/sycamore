/**
 * Anthropic provider — the reference implementation.
 *
 * Maps CanonicalRequest to the Anthropic Messages API and maps the
 * response back to CanonicalResponse. Supports cache_control hints
 * on system blocks and native tool_use/tool_result blocks.
 */

import Anthropic from "@anthropic-ai/sdk";
import type {
  MessageParam,
  TextBlockParam,
  ImageBlockParam,
  ToolResultBlockParam,
  ContentBlockParam,
} from "@anthropic-ai/sdk/resources/messages/messages.js";
import { log } from "../lib/log.js";
import { PROVIDER_TIMEOUTS } from "../constants.js";
import { ModelProvider, type ProviderCapabilities, type ModelInfo } from "./base.js";
import { dropsSamplingParams } from "./sampling-params.js";
import { minimalThinkingParams, THINKING_MODES } from "./thinking.js";
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalMessage,
  ContentBlock,
  ImageBlock,
  StopReason,
  SystemBlock,
  ToolResultContentBlock,
} from "./types.js";

// ── Request mapping ───────────────────────────────────────────────

/** Exported for unit testing — not part of the provider's public API. */
export function mapSystemBlocks(blocks: SystemBlock[]): TextBlockParam[] {
  // Anthropic caps cache_control at 4 breakpoints per request. The
  // memory strategy may mark several tiers as cacheable (SOUL,
  // SAFETY, core, long-term). For Sycamore we only need ONE breakpoint
  // to cover the full cached prefix — partial-invalidation across
  // tiers isn't a workload we have. Keep cache_control on the LAST
  // marked block, drop it from earlier ones. This leaves headroom for
  // breakpoints elsewhere (e.g. on tools[], added by
  // `markLastToolForCache`).
  let lastCachedIdx = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].cacheControl) {
      lastCachedIdx = i;
      break;
    }
  }
  return blocks.map((b, i) => ({
    type: "text" as const,
    text: b.text,
    ...(i === lastCachedIdx && {
      cache_control: { type: "ephemeral" as const },
    }),
  }));
}

/**
 * Anthropic's `ImageBlockParam.source.media_type` is a closed string
 * union (the four formats Anthropic vision accepts). Our `ImageBlock`
 * types `media_type` as plain `string` so the canonical type doesn't
 * have to track each provider's accepted set — runtime validation
 * (via `isImageMime` from `src/lib/mime.ts`) gates inputs upstream of
 * the adapter. Cast at the wire boundary.
 */
type AnthropicImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

function mapImageBlock(block: ImageBlock): ImageBlockParam {
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: block.media_type as AnthropicImageMediaType,
      data: block.data,
    },
  };
}

/**
 * Map a single member of a `ToolResultContentBlock[]` to Anthropic's
 * tool_result-content-array shape. The SDK accepts a mix of text and
 * image params inside `tool_result.content` natively — no splitting
 * required (OpenAI's adapter has to split; Anthropic doesn't).
 */
function mapToolResultContentMember(
  block: ToolResultContentBlock,
): TextBlockParam | ImageBlockParam {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "image":
      return mapImageBlock(block);
  }
}

/** Exported for unit testing — not part of the provider's public API. */
export function mapContentToParam(content: string | ContentBlock[]): string | ContentBlockParam[] {
  if (typeof content === "string") return content;

  return content.map((block): ContentBlockParam => {
    switch (block.type) {
      case "text":
        return { type: "text", text: block.text };
      case "tool_use":
        return {
          type: "tool_use",
          id: block.id,
          name: block.name,
          input: block.input,
        };
      case "tool_result": {
        let resultContent: string | ReturnType<typeof mapToolResultContentMember>[];
        if (typeof block.content === "string") {
          resultContent = block.content;
        } else if (Array.isArray(block.content)) {
          resultContent = block.content.map(mapToolResultContentMember);
        } else {
          // Type says this is unreachable, but a malformed tool_result
          // (e.g. content lost to `JSON.stringify(undefined)` upstream)
          // would otherwise crash the whole turn on `.map`. Fail loudly
          // and substitute a placeholder rather than taking down dispatch.
          log.warn("anthropic: tool_result block has non-string, non-array content", {
            toolUseId: block.tool_use_id,
          });
          resultContent = "[tool result unavailable]";
        }
        return {
          type: "tool_result",
          tool_use_id: block.tool_use_id,
          content: resultContent,
          is_error: block.is_error,
        } satisfies ToolResultBlockParam;
      }
      case "image":
        return mapImageBlock(block);
    }
  });
}

/** Exported for unit testing — not part of the provider's public API. */
export function mapMessages(messages: CanonicalMessage[]): MessageParam[] {
  return messages.map((m) => ({
    role: m.role,
    content: mapContentToParam(m.content),
  }));
}

// ── Image-bearing cache breakpoint (M33.4, Layer 1) ──────────────

/**
 * Detect whether a mapped Anthropic content-block param contains image
 * data. Used to decide whether a message benefits from a prompt-cache
 * breakpoint — image bytes are by far the largest input-token cost
 * the cache offsets.
 */
function paramContainsImage(block: ContentBlockParam): boolean {
  if (block.type === "image") return true;
  if (block.type === "tool_result" && Array.isArray(block.content)) {
    return block.content.some((b) => b.type === "image");
  }
  return false;
}

/**
 * Add a single `cache_control: ephemeral` breakpoint to the LAST
 * content block of the LAST message that carries image bytes. Returns
 * the messages unchanged when no image-bearing message is present.
 *
 * Why one breakpoint: Anthropic allows 4 breakpoints per request; the
 * existing system-block + tools strategy uses 2, leaving 2 free. We
 * use 1 for "everything up to here is stable" — this single mark
 * caches the prefix INCLUDING all preceding images, so subsequent
 * requests within the 5-minute TTL get cache reads at ~10% of normal
 * input cost for the image bytes. Future refinement could use the
 * second free breakpoint for finer-grained per-image caching of
 * older images that out-survive a later content shift.
 *
 * Why mark the LAST content block of the message (not the image
 * itself): the cache prefix extends to and including the marked block,
 * so marking the final block captures any trailing text the operator
 * wrote after the image too. This creates a clean "end of this turn's
 * input" cache boundary that's stable across follow-up requests.
 *
 * Exported for unit testing — not part of the provider's public API.
 */
export function markLastImageBearingMessageForCache(messages: MessageParam[]): MessageParam[] {
  let lastImageMessageIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (typeof msg.content === "string") continue;
    if (msg.content.some(paramContainsImage)) {
      lastImageMessageIdx = i;
      break;
    }
  }
  if (lastImageMessageIdx === -1) return messages;

  return messages.map((msg, i) => {
    if (i !== lastImageMessageIdx) return msg;
    if (typeof msg.content === "string") return msg;
    const lastBlockIdx = msg.content.length - 1;
    return {
      ...msg,
      content: msg.content.map((block, j) => {
        if (j !== lastBlockIdx) return block;
        return { ...block, cache_control: { type: "ephemeral" as const } };
      }),
    };
  });
}

// ── Response mapping ──────────────────────────────────────────────

function mapResponseBlocks(blocks: Anthropic.ContentBlock[]): ContentBlock[] {
  const result: ContentBlock[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      result.push({ type: "text", text: block.text });
    } else if (block.type === "tool_use") {
      result.push({
        type: "tool_use",
        id: block.id,
        name: block.name,
        input: block.input,
      });
    }
    // Other block types (thinking, redacted_thinking) are dropped: nothing
    // downstream uses them. `send()` logs how many were dropped at debug.
  }
  return result;
}

function mapStopReason(reason: string | null): StopReason | null {
  if (
    reason === "end_turn" ||
    reason === "tool_use" ||
    reason === "max_tokens" ||
    reason === "stop_sequence"
  ) {
    return reason;
  }
  return null;
}

// ── Provider implementation ───────────────────────────────────────

const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_API_VERSION = "2023-06-01";

interface AnthropicModelsResponse {
  data: Array<{ id: string; type?: string; display_name?: string }>;
  has_more?: boolean;
  last_id?: string;
}

export class AnthropicProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false, // Streaming is M4.4 / M11.
    cacheControl: true,
    nativeTools: true,
  };

  private readonly apiKey: string;
  private readonly client: Anthropic;

  constructor(apiKey: string) {
    super();
    this.apiKey = apiKey;
    this.client = new Anthropic({ apiKey });
  }

  override async listModels(): Promise<ModelInfo[]> {
    // /v1/models returns { id, display_name } per model. Context windows
    // and modalities are NOT in this response — they live in Anthropic's
    // model cards, not the API. The catalogue's defaults table (M28.3)
    // fills those in keyed by model-family substring.
    const models: ModelInfo[] = [];
    let afterId: string | undefined;

    while (true) {
      const url = new URL(`${ANTHROPIC_API_BASE_URL}/v1/models`);
      url.searchParams.set("limit", "1000");
      if (afterId) url.searchParams.set("after_id", afterId);

      const res = await fetch(url.toString(), {
        headers: {
          "x-api-key": this.apiKey,
          "anthropic-version": ANTHROPIC_API_VERSION,
        },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUTS.MODEL_LIST_MS),
      });

      if (!res.ok) {
        const errorBody = await res.text();
        throw new Error(`Anthropic /v1/models error (${res.status}): ${errorBody}`);
      }

      const body = (await res.json()) as AnthropicModelsResponse;
      for (const m of body.data) {
        if (typeof m.id !== "string") continue;
        models.push({ id: `anthropic/${m.id}` });
      }

      if (!body.has_more || !body.last_id) break;
      afterId = body.last_id;
    }

    log.debug("anthropic listModels", { count: models.length });
    return models;
  }

  async send(request: CanonicalRequest): Promise<CanonicalResponse> {
    const system = request.system.length > 0 ? mapSystemBlocks(request.system) : undefined;
    const tools =
      request.tools.length > 0
        ? request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: {
              type: "object" as const,
              ...t.input_schema,
            },
            ...(t.cacheControl && {
              cache_control: { type: "ephemeral" as const },
            }),
          }))
        : undefined;

    log.debug("anthropic request", {
      model: request.target.model,
      messageCount: request.messages.length,
      toolCount: request.tools.length,
      systemBlocks: request.system.length,
    });

    const messages = markLastImageBearingMessageForCache(mapMessages(request.messages));

    // Opus 4.7+ and Sonnet 5 reject non-default sampling params with a
    // 400 — omit them for those models rather than let the call fail.
    const omitSamplingParams = dropsSamplingParams(request.target.model);
    if (omitSamplingParams && (request.temperature !== undefined || request.topP !== undefined)) {
      log.debug("anthropic: dropping deprecated sampling params for model", {
        model: request.target.model,
        temperature: request.temperature,
        topP: request.topP,
      });
    }

    // Models that think by default spend output budget on it; a caller
    // that needs the whole budget for its answer asks for the minimum.
    //
    // The cast is for `between_tools` (Sonnet 5.5), which SDK 0.88's types
    // predate. The API accepts it, and the SDK sends the body as given.
    const thinkingParams = (
      request.thinking === THINKING_MODES.minimal ? minimalThinkingParams(request.target.model) : {}
    ) as Pick<Anthropic.MessageCreateParamsNonStreaming, "thinking" | "output_config">;

    const response = await this.client.messages.create({
      model: request.target.model,
      max_tokens: request.maxTokens,
      messages,
      ...(system && { system }),
      ...(tools && { tools }),
      ...(!omitSamplingParams &&
        request.temperature !== undefined && { temperature: request.temperature }),
      ...(!omitSamplingParams && request.topP !== undefined && { top_p: request.topP }),
      ...(request.stopSequences && { stop_sequences: request.stopSequences }),
      ...thinkingParams,
    });

    const thinkingBlocks = response.content.filter(
      (block) => block.type === "thinking" || block.type === "redacted_thinking",
    ).length;
    log.debug("anthropic response", {
      model: response.model,
      stopReason: response.stop_reason,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      thinkingBlocks,
    });

    return {
      content: mapResponseBlocks(response.content),
      stopReason: mapStopReason(response.stop_reason),
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: response.usage.cache_read_input_tokens ?? undefined,
        cacheWriteTokens: response.usage.cache_creation_input_tokens ?? undefined,
      },
      model: response.model,
      provider: this.name,
    };
  }
}
