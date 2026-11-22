/**
 * LocalProvider — LAN-hosted Ollama-compatible endpoint.
 *
 * v1 speaks
 * Ollama-native `/api/chat` only — OpenAI-compat is a later mode switch
 * once a real OpenAI-compat local runtime is in play.
 *
 * What v1 does NOT do: streaming, prompt caching, native tools. Tool
 * definitions passed in are dropped with a warn log; tool_use /
 * tool_result content blocks in message history are dropped the same
 * way. These are separable later work — v1 is "Sycamore can chat with
 * a LAN box via an alias".
 *
 * Load-bearing design points from 2026-04-21 Pi hardware testing:
 *
 * - Always sends an explicit `num_predict`. Don't trust the runtime
 *   default — `hailo-ollama`'s appears uncapped, which yields runaway
 *   generation on open-ended prompts.
 * - Surfaces `done_reason` in debug logs; warns on "length" stops since
 *   they indicate `num_predict` was too tight for the workload.
 */

import { log } from "../lib/log.js";
import { PROVIDER_TIMEOUTS } from "../constants.js";
import { ModelProvider, type ProviderCapabilities, type ModelInfo } from "./base.js";
import { tryGetModelCatalogue } from "./catalogue.js";
import { renderImagePlaceholder, stringifyToolResultContent } from "./content-blocks.js";
import { flattenSystemBlocks } from "./openai-format.js";
import { checkRequestFitsContext } from "./request-size.js";
import type {
  CanonicalMessage,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalUsage,
  ContentBlock,
  StopReason,
} from "./types.js";

export type LocalProviderProtocol = "ollama-native" | "openai";

export interface LocalProviderOptions {
  name: string;
  baseUrl: string;
  apiKey?: string;
  protocol?: LocalProviderProtocol;
}

// ── Ollama-native wire format ─────────────────────────────────────

interface OllamaMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface OllamaChatRequest {
  model: string;
  messages: OllamaMessage[];
  stream: false;
  options: Record<string, unknown>;
}

interface OllamaChatResponse {
  model: string;
  created_at: string;
  message: { role: "assistant"; content: string };
  done: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  total_duration?: number;
}

interface OllamaTagsResponse {
  models?: Array<{
    name?: unknown;
    model?: unknown;
    details?: { family?: unknown; parameter_size?: unknown } | null;
  }>;
}

// ── Helpers ───────────────────────────────────────────────────────

interface MappedMessages {
  messages: OllamaMessage[];
  droppedBlockCount: number;
}

function mapToOllamaMessages(messages: CanonicalMessage[]): MappedMessages {
  let droppedBlockCount = 0;
  const result: OllamaMessage[] = messages.map((m) => {
    if (typeof m.content === "string") {
      return { role: m.role, content: m.content };
    }
    const textParts: string[] = [];
    for (const block of m.content as ContentBlock[]) {
      if (block.type === "text") {
        textParts.push(block.text);
      } else if (block.type === "image") {
        // M33.6: render image bytes as a sized placeholder. LocalProvider
        // isn't vision-capable in v1, but a visible placeholder beats
        // silent loss — captured requests show what was sent, operators
        // see what was dropped, and a future vision-capable local stack
        // can be wired up by replacing this branch with real handling.
        textParts.push(renderImagePlaceholder(block));
      } else if (block.type === "tool_result") {
        // Render tool_result text content + any nested image
        // placeholders. `nativeTools: false` means we never produce a
        // tool_use of our own, but conversation history that arrived
        // here from a different alias (e.g. operator switched from
        // Anthropic to LocalProvider mid-conversation) may carry
        // tool_results we should at least surface as text for the local
        // model's continuity. Drops `is_error` flag and tool_use_id —
        // not useful to a non-tool-aware stack.
        textParts.push(stringifyToolResultContent(block.content));
      } else {
        // tool_use: dropped silently — no local stack consumes it.
        droppedBlockCount++;
      }
    }
    return { role: m.role, content: textParts.join("\n\n") };
  });
  return { messages: result, droppedBlockCount };
}

function mapDoneReason(reason: string | undefined): StopReason | null {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    default:
      return null;
  }
}

// ── Class ─────────────────────────────────────────────────────────

export class LocalProvider extends ModelProvider {
  readonly name: string;
  override readonly isLocal = true;
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };

  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly protocol: LocalProviderProtocol;

  constructor(options: LocalProviderOptions) {
    super();
    this.name = options.name;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.protocol = options.protocol ?? "ollama-native";

    if (this.protocol !== "ollama-native") {
      throw new Error(
        `LocalProvider "${this.name}": protocol "${this.protocol}" not yet supported. ` +
          `Use "ollama-native" until OpenAI-compat mode lands.`,
      );
    }
  }

  async send(request: CanonicalRequest): Promise<CanonicalResponse> {
    // Pre-flight: if the catalogue knows this model's context window
    // and the request won't fit, refuse to dispatch. Cheaper and more
    // informative than the "cache size was reached" 500 we'd get back
    // from a compiled HEF whose seq_len is smaller than our memory
    // stack. The catalogue isn't always available (unit tests bypass
    // it); skip silently when absent.
    const catalogue = tryGetModelCatalogue();
    if (catalogue) {
      const entry = await catalogue.get(`${this.name}/${request.target.model}`);
      const issue = checkRequestFitsContext(request, entry?.contextTokens);
      if (issue) {
        log.error("local provider pre-flight failed", {
          provider: this.name,
          model: request.target.model,
          detail: issue,
        });
        throw new Error(issue);
      }
    }

    if (request.tools.length > 0) {
      log.warn("local provider dropping tool definitions (nativeTools: false)", {
        provider: this.name,
        toolCount: request.tools.length,
      });
    }

    const wireMessages: OllamaMessage[] = [];
    const systemText = flattenSystemBlocks(request.system);
    if (systemText.length > 0) {
      wireMessages.push({ role: "system", content: systemText });
    }

    const { messages: historyMessages, droppedBlockCount } = mapToOllamaMessages(request.messages);
    wireMessages.push(...historyMessages);

    if (droppedBlockCount > 0) {
      log.warn("local provider dropped non-text content blocks", {
        provider: this.name,
        droppedBlockCount,
      });
    }

    const requestOptions: Record<string, unknown> = {
      num_predict: request.maxTokens,
    };
    if (request.temperature !== undefined) requestOptions.temperature = request.temperature;
    if (request.topP !== undefined) requestOptions.top_p = request.topP;
    if (request.stopSequences && request.stopSequences.length > 0) {
      requestOptions.stop = request.stopSequences;
    }

    const body: OllamaChatRequest = {
      model: request.target.model,
      messages: wireMessages,
      stream: false,
      options: requestOptions,
    };

    log.debug("local provider request", {
      provider: this.name,
      model: request.target.model,
      messageCount: wireMessages.length,
      numPredict: request.maxTokens,
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUTS.REQUEST_MS),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      throw new Error(`LocalProvider "${this.name}" API error (${res.status}): ${errorBody}`);
    }

    const response = (await res.json()) as OllamaChatResponse;

    // A stream:false request should always get back done:true. If we
    // see done:false, the runtime ignored our stream flag and returned
    // the first chunk of an NDJSON stream. Not worth heroically parsing.
    if (!response.done) {
      throw new Error(
        `LocalProvider "${this.name}": expected done:true but got done:false. ` +
          `Runtime may not honour stream:false.`,
      );
    }

    const stopReason = mapDoneReason(response.done_reason);

    if (response.done_reason === "length") {
      log.warn("local provider hit num_predict limit", {
        provider: this.name,
        model: request.target.model,
        numPredict: request.maxTokens,
      });
    }

    log.debug("local provider response", {
      provider: this.name,
      model: response.model,
      doneReason: response.done_reason,
      inputTokens: response.prompt_eval_count,
      outputTokens: response.eval_count,
    });

    const usage: CanonicalUsage = {
      inputTokens: response.prompt_eval_count ?? 0,
      outputTokens: response.eval_count ?? 0,
    };

    return {
      content: [{ type: "text", text: response.message.content }],
      stopReason,
      usage,
      model: response.model,
      provider: this.name,
    };
  }

  override async listModels(): Promise<ModelInfo[]> {
    // /api/tags is the Ollama-native model-listing endpoint. The
    // response carries model name + details.family + parameter_size but
    // NOT context_length — small-box runtimes don't advertise it. The
    // catalogue defaults table (M28.3), keyed by family substring with
    // longest-prefix-match, fills the gap.
    const headers: Record<string, string> = {};
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const res = await fetch(`${this.baseUrl}/api/tags`, {
      headers,
      signal: AbortSignal.timeout(PROVIDER_TIMEOUTS.MODEL_LIST_MS),
    });

    if (!res.ok) {
      const errorBody = await res.text();
      throw new Error(`LocalProvider "${this.name}" /api/tags error (${res.status}): ${errorBody}`);
    }

    const body = (await res.json()) as OllamaTagsResponse;
    const rawModels = Array.isArray(body.models) ? body.models : [];
    const models: ModelInfo[] = [];

    for (const raw of rawModels) {
      const name =
        typeof raw.name === "string"
          ? raw.name
          : typeof raw.model === "string"
            ? raw.model
            : undefined;
      if (!name) continue;
      models.push({ id: `${this.name}/${name}` });
    }

    log.debug("local provider listModels", { provider: this.name, count: models.length });
    return models;
  }
}
