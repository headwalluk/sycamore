/**
 * OpenRouter provider — the adapter-path validation target.
 *
 * Maps CanonicalRequest to the OpenAI chat completions format used by
 * OpenRouter's API, and maps the response back to CanonicalResponse.
 * System blocks are flattened into a single system message; cache-control
 * hints are silently dropped; tool_use/tool_result blocks are remapped
 * to OpenAI's tool_calls / role:"tool" format.
 */

import { log } from "../lib/log.js";
import { PROVIDER_TIMEOUTS } from "../constants.js";
import { ModelProvider, type ProviderCapabilities, type ModelInfo } from "./base.js";
import { dropsSamplingParams } from "./sampling-params.js";
import { minimalReasoningForOpenRouter, THINKING_MODES } from "./thinking.js";
import {
  flattenSystemBlocks,
  mapMessagesToOpenAI,
  mapOpenAIResponse,
  mapOpenAIUsage,
  mapToolDefs,
  type OpenAIChatCompletion,
  type OpenAIMessage,
} from "./openai-format.js";
import type { CanonicalRequest, CanonicalResponse } from "./types.js";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

export class OpenRouterProvider extends ModelProvider {
  readonly name = "openrouter";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };

  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(apiKey: string, baseUrl?: string) {
    super();
    this.apiKey = apiKey;
    this.baseUrl = baseUrl ?? DEFAULT_BASE_URL;
  }

  async send(request: CanonicalRequest): Promise<CanonicalResponse> {
    // Build the messages array: optional system message + conversation.
    const messages: OpenAIMessage[] = [];

    const systemText = flattenSystemBlocks(request.system);
    if (systemText.length > 0) {
      messages.push({ role: "system", content: systemText });
    }

    messages.push(...mapMessagesToOpenAI(request.messages));

    // Build the tools array (omit if empty).
    const tools = request.tools.length > 0 ? mapToolDefs(request.tools) : undefined;

    // Opus 4.7+ and Sonnet 5 reject non-default sampling params with a
    // 400 — omit them when routing those models through OpenRouter too.
    const omitSamplingParams = dropsSamplingParams(request.target.model);
    if (omitSamplingParams && (request.temperature !== undefined || request.topP !== undefined)) {
      log.debug("openrouter: dropping deprecated sampling params for model", {
        model: request.target.model,
        temperature: request.temperature,
        topP: request.topP,
      });
    }

    const body: Record<string, unknown> = {
      model: request.target.model,
      messages,
      max_tokens: request.maxTokens,
      ...(tools && { tools }),
      ...(!omitSamplingParams &&
        request.temperature !== undefined && { temperature: request.temperature }),
      ...(!omitSamplingParams && request.topP !== undefined && { top_p: request.topP }),
      ...(request.stopSequences && { stop: request.stopSequences }),
      ...(request.thinking === THINKING_MODES.minimal &&
        minimalReasoningForOpenRouter(request.target.model)),
    };

    log.debug("openrouter request", {
      model: request.target.model,
      messageCount: messages.length,
      toolCount: request.tools.length,
    });

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://github.com/sycamore-agent",
        "X-Title": "Sycamore",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUTS.REQUEST_MS),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      throw new Error(`OpenRouter API error (${res.status}): ${errorBody}`);
    }

    const completion = (await res.json()) as OpenAIChatCompletion;

    const { content, stopReason } = mapOpenAIResponse(completion);
    // Some OpenRouter-fronted models omit the usage block. That's a benign
    // accounting gap (mapOpenAIUsage defaults to 0), not a failed turn — but
    // log it so a run showing 0 tokens is explainable rather than mysterious.
    if (completion.usage == null) {
      log.debug("openrouter response omitted usage block; token counts default to 0", {
        model: completion.model,
      });
    }
    const usage = mapOpenAIUsage(completion.usage);

    log.debug("openrouter response", {
      model: completion.model,
      stopReason,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
    });

    return {
      content,
      stopReason,
      usage,
      model: completion.model,
      provider: this.name,
    };
  }

  override async listModels(): Promise<ModelInfo[]> {
    const res = await fetch(`${this.baseUrl}/models`, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUTS.MODEL_LIST_MS),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      throw new Error(`OpenRouter /models error (${res.status}): ${errorBody}`);
    }

    const body = (await res.json()) as { data?: unknown[] };
    const rawData = Array.isArray(body.data) ? body.data : [];
    const models: ModelInfo[] = [];

    for (const raw of rawData) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as {
        id?: unknown;
        context_length?: unknown;
        architecture?: { input_modalities?: unknown; modality?: unknown };
      };
      if (typeof entry.id !== "string") continue;

      const info: ModelInfo = { id: `openrouter/${entry.id}` };

      if (typeof entry.context_length === "number" && entry.context_length > 0) {
        info.contextTokens = entry.context_length;
      }

      info.modalities = parseOpenRouterModality(entry.architecture);
      if (info.modalities === undefined) delete info.modalities;

      models.push(info);
    }

    log.debug("openrouter listModels", { count: models.length });
    return models;
  }
}

/**
 * OpenRouter's architecture shape has drifted over time — newer entries
 * expose `input_modalities: string[]`, older ones use a `modality` string.
 * Prefer the array when present; fall back to the string; return
 * undefined for anything we can't confidently classify (catalogue
 * defaults fill in).
 */
function parseOpenRouterModality(
  arch: { input_modalities?: unknown; modality?: unknown } | undefined,
): "text" | "text+image" | undefined {
  if (!arch) return undefined;

  if (Array.isArray(arch.input_modalities)) {
    const mods = arch.input_modalities.filter((m): m is string => typeof m === "string");
    if (mods.includes("image")) return "text+image";
    if (mods.includes("text")) return "text";
  }

  if (typeof arch.modality === "string") {
    if (arch.modality.includes("image")) return "text+image";
    if (arch.modality.length > 0) return "text";
  }

  return undefined;
}
