/**
 * ModelProvider base class and provider registry.
 *
 * Each LLM provider (Anthropic, OpenRouter, etc.) extends ModelProvider
 * and implements the `send()` method. The registry maps provider names
 * to instances, allowing alias resolution to route requests to the
 * correct provider.
 */

import { log } from "../lib/log.js";
import type { CanonicalRequest, CanonicalResponse } from "./types.js";

// ── Capability flags ──────────────────────────────────────────────

export interface ProviderCapabilities {
  /** Provider supports streaming responses. */
  streaming: boolean;
  /** Provider supports cache_control hints on system blocks. */
  cacheControl: boolean;
  /** Provider supports native tool_use / tool_result blocks. */
  nativeTools: boolean;
}

// ── Model catalogue ───────────────────────────────────────────────

// `ModelModalities` + `isModelModalities` live in their own zero-dep
// module to avoid a load-order cycle with `src/config/toml.ts` (which
// validates the operator-supplied modality and would otherwise pull
// log → config → toml → base before any of them have initialised).
// Re-export the type here so existing `import type { ModelModalities }
// from "./base.js"` call sites continue to work.
export type { ModelModalities } from "./model-modalities.js";
export { isModelModalities } from "./model-modalities.js";

import type { ModelModalities } from "./model-modalities.js";

/**
 * What a provider knows about one of its models. Optional fields are
 * absent when the upstream API doesn't report them — the catalogue
 * layer (M28.3) enriches from `model-defaults.ts` in those cases.
 */
export interface ModelInfo {
  /** Full provider/model identifier, e.g. "anthropic/claude-sonnet-4-5". */
  id: string;
  /** Input modalities. Absent when the provider doesn't report. */
  modalities?: ModelModalities;
  /** Context window in tokens. Absent when the provider doesn't report. */
  contextTokens?: number;
}

// ── Base class ────────────────────────────────────────────────────

export abstract class ModelProvider {
  /** Provider identifier (e.g., "anthropic", "openrouter"). */
  abstract readonly name: string;

  /** What this provider supports. */
  abstract readonly capabilities: ProviderCapabilities;

  /**
   * Whether this provider speaks to a LAN-hosted endpoint. Drives the
   * catalogue's `local` column and its "never cache this provider's
   * models list" behaviour (LAN boxes can have models pulled/deleted
   * at will — stale cache would lie to the operator). Default false;
   * `LocalProvider` overrides to true.
   */
  readonly isLocal: boolean = false;

  /**
   * Send a canonical request and return a canonical response.
   * The provider maps to/from its native API format internally.
   */
  abstract send(request: CanonicalRequest): Promise<CanonicalResponse>;

  /**
   * List the models this provider exposes. The default implementation
   * returns an empty array — providers that want to participate in the
   * model catalogue (M28.3) override. Errors from the underlying API
   * propagate; the catalogue decides whether to swallow-and-log or
   * escalate.
   */
  async listModels(): Promise<ModelInfo[]> {
    return [];
  }

  /**
   * Whether this provider has the credentials it needs to work. Default
   * returns true — a provider that got as far as being registered has
   * whatever it needs (Anthropic/OpenRouter only get constructed when
   * their env key is present; LocalProvider only needs a baseUrl). The
   * catalogue surfaces this as its `auth` column. Providers with more
   * nuanced credential shapes can override to return false when they
   * know the creds are malformed; not needed for v1.
   */
  hasAuth(): boolean {
    return true;
  }
}

// ── Registry ──────────────────────────────────────────────────────

const providers = new Map<string, ModelProvider>();

/** Register a provider instance. Called at startup. */
export function registerProvider(provider: ModelProvider): void {
  if (providers.has(provider.name)) {
    throw new Error(`Duplicate provider registration: "${provider.name}"`);
  }
  providers.set(provider.name, provider);
  log.debug("provider registered", { name: provider.name });
}

/** Look up a provider by name. Returns undefined if not registered. */
export function getProvider(name: string): ModelProvider | undefined {
  return providers.get(name);
}

/** List all registered provider names. */
export function listProviders(): string[] {
  return [...providers.keys()].sort();
}

/**
 * Clear all registered providers. Only used in tests to reset state
 * between test cases.
 */
export function clearProviders(): void {
  providers.clear();
}
