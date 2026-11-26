/**
 * Model catalogue — cross-provider browsable map of every model
 * Sycamore might dispatch to.
 *
 * v1 is
 * the data layer: `listModels()` from each registered provider,
 * enriched with `src/providers/model-defaults.ts` and with operator
 * overrides from `sycamore.toml`, cached to disk with a 24h TTL for
 * remote providers (local providers skip the cache entirely —
 * operators pull and delete Ollama models at will).
 *
 * Not yet wired into app.ts — M28.4 (the `sycamore model list` CLI)
 * and M28.5 (startup alias validation) are the first real consumers.
 * Exported as a module-level singleton via `initModelCatalogue` /
 * `getModelCatalogue`; a class constructor is also exported for tests
 * and for operators who want to build an ad-hoc catalogue without
 * touching global state.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { log } from "../lib/log.js";
import type { AliasMap } from "./aliases.js";
import { resolveAlias } from "./aliases.js";
import type { ModelInfo, ModelModalities, ModelProvider } from "./base.js";
import { lookupModelDefaults } from "./model-defaults.js";
import type { ModelOverride } from "../config/toml.js";

// ── Types ─────────────────────────────────────────────────────────

export interface ModelCatalogueEntry {
  id: string;
  modalities?: ModelModalities;
  contextTokens?: number;
  /** True when the model is served by a LAN-hosted provider. */
  local: boolean;
  /** True when the provider has credentials Sycamore believes are good. */
  auth: boolean;
  /**
   * Tags computed from the alias map and config:
   * - `"default"` when the `default` alias resolves to this model.
   * - `"configured"` when any alias (directly or via chain) resolves here.
   * - `"alias:<name>"` for each alias whose ultimate target is this model.
   */
  tags: string[];
}

export interface CatalogueOptions {
  providers: readonly ModelProvider[];
  aliasMap?: AliasMap;
  operatorOverrides?: Record<string, ModelOverride>;
  /** Disk cache path. Omit to disable the cache (useful in tests). */
  cachePath?: string;
  /** Cache TTL in milliseconds. Defaults to 24h. */
  ttlMs?: number;
  /** Injectable clock for testing. Defaults to Date.now. */
  now?: () => number;
  /**
   * How long a build in which a provider's `listModels` failed is kept
   * before the next lookup rebuilds it. Defaults to 5 minutes.
   */
  failedBuildRetryMs?: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * A provider that couldn't list its models at startup (network not up
 * yet, a brief outage) used to stay missing until the next restart, so
 * every model it serves looked unknown. Retrying after this long keeps
 * one bad moment from lasting days, without calling a down provider on
 * every request.
 */
const DEFAULT_FAILED_BUILD_RETRY_MS = 5 * 60 * 1000;
const CACHE_FILE_VERSION = 1;

interface CacheFileShape {
  version: number;
  entries: Record<string, { fetched_at: string; models: ModelInfo[] }>;
}

// ── Class ─────────────────────────────────────────────────────────

/**
 * Status of the most recent attempt to fetch a provider's models:
 * - `"fetched"` — listModels returned (from network or cache).
 * - `"errored"` — listModels threw and was logged-and-skipped.
 *
 * Alias validation (M28.5) uses this to distinguish "this provider
 * genuinely doesn't serve that model" from "we couldn't tell because
 * the provider was unreachable" — the first is a hard config error,
 * the second is a soft warning that shouldn't block daemon startup.
 */
export type ProviderFetchStatus = "fetched" | "errored";

export class ModelCatalogue {
  private readonly providers: readonly ModelProvider[];
  private readonly aliasMap: AliasMap;
  private readonly operatorOverrides: Record<string, ModelOverride>;
  private readonly cachePath: string | undefined;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly failedBuildRetryMs: number;

  private entries: Map<string, ModelCatalogueEntry> | null = null;
  private providerStatus: Map<string, ProviderFetchStatus> = new Map();
  private pendingBuild: Promise<Map<string, ModelCatalogueEntry>> | null = null;
  /** Set when the last build had a failed provider: rebuild after this time. */
  private rebuildAfter: number | null = null;
  /** Model ids already warned about in `modalitiesFor`, so the log isn't flooded. */
  private readonly warnedMissing = new Set<string>();

  constructor(options: CatalogueOptions) {
    this.providers = options.providers;
    this.aliasMap = options.aliasMap ?? {};
    this.operatorOverrides = options.operatorOverrides ?? {};
    this.cachePath = options.cachePath;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.failedBuildRetryMs = options.failedBuildRetryMs ?? DEFAULT_FAILED_BUILD_RETRY_MS;
  }

  /**
   * Return every model in the catalogue, sorted by id. Builds on first
   * call; subsequent calls return the cached map unless `refresh` is
   * set. Concurrent calls share the same in-flight build.
   */
  async list(options: { refresh?: boolean } = {}): Promise<ModelCatalogueEntry[]> {
    if (options.refresh) {
      this.entries = null;
      this.pendingBuild = null;
    }

    const map = await this.ensureBuilt();
    return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Fetch a single entry by id (`provider/model`). */
  async get(id: string): Promise<ModelCatalogueEntry | undefined> {
    const map = await this.ensureBuilt();
    return map.get(id);
  }

  /**
   * The input modalities for a model id (`provider/model`). Uses the
   * catalogue entry when there is one. When there isn't (its provider
   * couldn't list its models, say), falls back to the operator override
   * and then the family-defaults table, the same sources `enrich` would
   * have used, and logs a warning once per id. Without the fallback, a
   * failed model list made every model look text-only, and the agent
   * told people it couldn't see images for days.
   */
  async modalitiesFor(id: string): Promise<ModelModalities | undefined> {
    const entry = await this.get(id);
    if (entry) return entry.modalities;

    const fallback = this.operatorOverrides[id]?.modalities ?? lookupModelDefaults(id).modalities;
    if (!this.warnedMissing.has(id)) {
      this.warnedMissing.add(id);
      log.warn("catalogue: model not in the catalogue, using default modalities", {
        model: id,
        modalities: fallback ?? "(unknown)",
        failedProviders: this.failedProviderNames().join(",") || "(none)",
      });
    }
    return fallback;
  }

  private failedProviderNames(): string[] {
    return [...this.providerStatus.entries()]
      .filter(([, status]) => status === "errored")
      .map(([name]) => name);
  }

  /**
   * Per-provider fetch status from the most recent build. Returns
   * undefined for providers not in the catalogue's registered list.
   * Alias validation uses this to tell "model genuinely missing" from
   * "we couldn't fetch this provider's model list".
   */
  async getProviderStatus(name: string): Promise<ProviderFetchStatus | undefined> {
    await this.ensureBuilt();
    return this.providerStatus.get(name);
  }

  /**
   * Names of the providers this catalogue has in its registered set,
   * whether or not their listModels() call succeeded. Alias validation
   * uses this to distinguish "unknown provider" (hard error) from
   * "known provider whose models we couldn't fetch" (soft warning).
   */
  knownProviderNames(): string[] {
    return this.providers.map((p) => p.name);
  }

  private async ensureBuilt(): Promise<Map<string, ModelCatalogueEntry>> {
    if (this.entries && !this.isRebuildDue()) return this.entries;
    if (this.pendingBuild) return this.pendingBuild;

    if (this.entries) {
      log.info("catalogue: retrying providers that failed to list models", {
        providers: this.failedProviderNames().join(","),
      });
    }
    this.pendingBuild = this.build().finally(() => {
      this.pendingBuild = null;
    });
    this.entries = await this.pendingBuild;
    const hasFailedProvider = this.failedProviderNames().length > 0;
    this.rebuildAfter = hasFailedProvider ? this.now() + this.failedBuildRetryMs : null;
    return this.entries;
  }

  private isRebuildDue(): boolean {
    return this.rebuildAfter !== null && this.now() >= this.rebuildAfter;
  }

  private async build(): Promise<Map<string, ModelCatalogueEntry>> {
    const cache = this.cachePath ? this.readCache(this.cachePath) : undefined;
    const cacheUpdates: Record<string, { fetched_at: string; models: ModelInfo[] }> = {};
    const aliasTags = computeAliasTags(this.aliasMap);
    const map = new Map<string, ModelCatalogueEntry>();

    this.providerStatus = new Map();

    for (const provider of this.providers) {
      const providerModels = await this.modelsForProvider(provider, cache, cacheUpdates);
      for (const info of providerModels) {
        map.set(info.id, this.enrich(info, provider, aliasTags));
      }
    }

    if (this.cachePath && Object.keys(cacheUpdates).length > 0) {
      this.writeCache(this.cachePath, cache, cacheUpdates);
    }

    return map;
  }

  private async modelsForProvider(
    provider: ModelProvider,
    cache: CacheFileShape | undefined,
    cacheUpdates: Record<string, { fetched_at: string; models: ModelInfo[] }>,
  ): Promise<ModelInfo[]> {
    // Local providers never read from cache — operators pull/delete
    // models at will, so a 24h stale cache would lie.
    if (!provider.isLocal && cache) {
      const cached = cache.entries[provider.name];
      if (cached && this.isFresh(cached.fetched_at)) {
        log.debug("catalogue: cache hit", { provider: provider.name });
        this.providerStatus.set(provider.name, "fetched");
        return cached.models;
      }
    }

    try {
      const models = await provider.listModels();
      if (!provider.isLocal) {
        cacheUpdates[provider.name] = {
          fetched_at: new Date(this.now()).toISOString(),
          models,
        };
      }
      log.debug("catalogue: fetched models", {
        provider: provider.name,
        count: models.length,
      });
      this.providerStatus.set(provider.name, "fetched");
      return models;
    } catch (err) {
      // A flaky provider shouldn't take the whole catalogue down. Log
      // loudly and return nothing for this provider — `sycamore model
      // list` just won't surface its models this time.
      log.warn("catalogue: provider listModels failed", {
        provider: provider.name,
        error: err instanceof Error ? err.message : String(err),
      });
      this.providerStatus.set(provider.name, "errored");
      return [];
    }
  }

  private enrich(
    info: ModelInfo,
    provider: ModelProvider,
    aliasTags: Map<string, { isDefault: boolean; aliases: string[] }>,
  ): ModelCatalogueEntry {
    const defaults = lookupModelDefaults(info.id);
    const override = this.operatorOverrides[info.id];

    // Precedence: operator override > provider-reported > hardcoded default.
    const contextTokens = override?.contextTokens ?? info.contextTokens ?? defaults.contextTokens;
    const modalities = override?.modalities ?? info.modalities ?? defaults.modalities;

    const tagInfo = aliasTags.get(info.id);
    const tags: string[] = [];
    if (tagInfo?.isDefault) tags.push("default");
    if (tagInfo && tagInfo.aliases.length > 0) tags.push("configured");
    if (tagInfo) {
      for (const alias of tagInfo.aliases) {
        if (alias !== "default") tags.push(`alias:${alias}`);
      }
    }

    const entry: ModelCatalogueEntry = {
      id: info.id,
      local: provider.isLocal,
      auth: provider.hasAuth(),
      tags,
    };
    if (contextTokens !== undefined) entry.contextTokens = contextTokens;
    if (modalities !== undefined) entry.modalities = modalities;
    return entry;
  }

  private isFresh(fetchedAt: string): boolean {
    const ts = Date.parse(fetchedAt);
    if (Number.isNaN(ts)) return false;
    return this.now() - ts < this.ttlMs;
  }

  private readCache(path: string): CacheFileShape | undefined {
    if (!existsSync(path)) return undefined;
    try {
      const raw = readFileSync(path, "utf-8");
      const parsed = JSON.parse(raw) as unknown;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        (parsed as CacheFileShape).version !== CACHE_FILE_VERSION ||
        typeof (parsed as CacheFileShape).entries !== "object"
      ) {
        log.warn("catalogue: cache file shape invalid, ignoring", { path });
        return undefined;
      }
      return parsed as CacheFileShape;
    } catch (err) {
      log.warn("catalogue: cache file unreadable, refetching", {
        path,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  private writeCache(
    path: string,
    existing: CacheFileShape | undefined,
    updates: Record<string, { fetched_at: string; models: ModelInfo[] }>,
  ): void {
    const merged: CacheFileShape = {
      version: CACHE_FILE_VERSION,
      entries: { ...(existing?.entries ?? {}), ...updates },
    };
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(merged, null, 2), { mode: 0o600 });
    } catch (err) {
      log.warn("catalogue: cache file write failed", {
        path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// ── Tag computation ───────────────────────────────────────────────

/**
 * Walk every alias in the map, resolve each to a concrete provider/model,
 * and attribute the alias to its target. Returns a map keyed by model
 * id with the aliases that point there + whether `default` is among
 * them. Aliases that fail to resolve are skipped silently (the catalogue
 * isn't the place to validate aliases — M28.5 does that at startup).
 */
function computeAliasTags(
  aliasMap: AliasMap,
): Map<string, { isDefault: boolean; aliases: string[] }> {
  const result = new Map<string, { isDefault: boolean; aliases: string[] }>();

  for (const aliasName of Object.keys(aliasMap)) {
    let resolved;
    try {
      resolved = resolveAlias(aliasName, aliasMap);
    } catch (error) {
      log.debug("catalogue: alias doesn't resolve, leaving it out", { alias: aliasName, error });
      continue;
    }
    const id = `${resolved.target.provider}/${resolved.target.model}`;
    const existing = result.get(id) ?? { isDefault: false, aliases: [] };
    existing.aliases.push(aliasName);
    if (aliasName === "default") existing.isDefault = true;
    result.set(id, existing);
  }

  return result;
}

// ── Module-level singleton ────────────────────────────────────────

let instance: ModelCatalogue | null = null;

/**
 * Install the module-level catalogue. Called once from `app.ts` on
 * startup with the registered providers + alias map + operator
 * overrides + cache path. Reinitialisation replaces the instance
 * wholesale — useful for the `--refresh` CLI flag and for tests.
 */
export function initModelCatalogue(options: CatalogueOptions): ModelCatalogue {
  instance = new ModelCatalogue(options);
  return instance;
}

/**
 * Fetch the module-level catalogue. Throws if `initModelCatalogue`
 * hasn't been called yet — consumers (CLI, alias validation) should
 * run after app bootstrap has wired things up.
 */
export function getModelCatalogue(): ModelCatalogue {
  if (!instance) {
    throw new Error("ModelCatalogue not initialised — call initModelCatalogue() first");
  }
  return instance;
}

/**
 * Non-throwing variant of `getModelCatalogue`. Returns undefined when
 * the catalogue isn't initialised — useful for lookups that are a
 * nice-to-have but mustn't crash when the catalogue is absent (e.g.
 * during tests, or in provider code paths that want a pre-flight
 * check without adding a hard boot dependency).
 */
export function tryGetModelCatalogue(): ModelCatalogue | undefined {
  return instance ?? undefined;
}

/** Test hook — resets the module-level singleton. */
export function clearModelCatalogue(): void {
  instance = null;
}

/**
 * Look up the input modalities the resolved target accepts. Wraps the
 * singleton catalogue's `modalitiesFor`; returns undefined when the
 * catalogue isn't initialised (tests), or when neither the catalogue,
 * an operator override nor the family-defaults table knows the model.
 * A model missing from the catalogue (its provider's model list failed)
 * falls back to the override and defaults. Used by every dispatch site to populate
 * `ToolContext.modelModalities` so that tools emitting non-text content
 * (images, future audio) can gate against text-only models. Added in M33.2.
 */
export async function lookupTargetModalities(target: {
  provider: string;
  model: string;
}): Promise<ModelModalities | undefined> {
  const catalogue = tryGetModelCatalogue();
  if (!catalogue) return undefined;
  return catalogue.modalitiesFor(`${target.provider}/${target.model}`);
}
