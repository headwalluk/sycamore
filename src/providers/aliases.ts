/**
 * Model alias resolution.
 *
 * Aliases map purpose-based names (chat, research, code, fast) to
 * provider/model targets with optional model parameters (temperature,
 * top_p, etc.).
 *
 * An alias entry can be:
 *   - A string: just a target (another alias name or "provider/model")
 *   - An object: { model: "provider/model", temperature?: number, ... }
 *
 * Aliases can point to other aliases (indirection). When resolving
 * through a chain, parameters merge — inner (more specific) values
 * override outer (more general) ones.
 *
 * Target format: "provider/model" (e.g., "anthropic/claude-sonnet-4-6").
 * If a target doesn't contain "/", it's treated as another alias name.
 */

import { log } from "../lib/log.js";
import type { ResolvedTarget } from "./types.js";

// ── Types ────────────────────────────────────────────────────────

/** Model parameters that can be attached to an alias. */
export interface ModelParams {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
}

/** An alias entry: either a bare string target or a table with model + params. */
export type AliasEntry = string | ({ model: string } & ModelParams);

/** The alias map: name → entry. */
export type AliasMap = Record<string, AliasEntry>;

/** Result of resolving an alias: target + merged parameters. */
export interface ResolvedAlias {
  target: ResolvedTarget;
  params: ModelParams;
}

// ── Defaults ─────────────────────────────────────────────────────

/**
 * Default aliases shipped with Sycamore. Used when no aliases are configured.
 *
 * Temperatures are purpose-tuned: warmer for open conversation, cooler for
 * work where correctness beats variety. `code` runs greedy (temperature 0) so
 * the agentic/edit path is as reproducible as possible; `research` keeps a
 * sliver of flexibility for synthesis without inviting hallucination; `chat`
 * sits warm enough to feel natural. `default` inherits `chat`'s params via the
 * indirection-merge in resolveAlias. `fast` (Haiku) is left parameterless — its
 * callers (auto-title, quick classification) don't need a tuned temperature.
 */
export const DEFAULT_ALIASES: AliasMap = {
  default: "chat",
  chat: { model: "anthropic/claude-sonnet-4-6", temperature: 0.4 },
  fast: "anthropic/claude-haiku-5-5",
  research: { model: "anthropic/claude-sonnet-4-6", temperature: 0.1 },
  code: { model: "anthropic/claude-sonnet-4-6", temperature: 0 },
};

// ── Resolution ───────────────────────────────────────────────────

const MAX_INDIRECTION_DEPTH = 10;

/**
 * Parse a "provider/model" string into a ResolvedTarget.
 * The provider is everything before the first "/"; the model is the rest.
 */
function parseTarget(target: string): ResolvedTarget {
  const slashIndex = target.indexOf("/");
  if (slashIndex === -1) {
    throw new Error(`Invalid model target: "${target}". Expected format: "provider/model".`);
  }
  return {
    provider: target.slice(0, slashIndex),
    model: target.slice(slashIndex + 1),
  };
}

/** Extract the target string from an alias entry. */
function entryTarget(entry: AliasEntry): string {
  return typeof entry === "string" ? entry : entry.model;
}

/** Extract parameters from an alias entry (empty object for bare strings). */
function entryParams(entry: AliasEntry): ModelParams {
  if (typeof entry === "string") return {};
  const params: ModelParams = {};
  if (entry.temperature !== undefined) params.temperature = entry.temperature;
  if (entry.topP !== undefined) params.topP = entry.topP;
  if (entry.maxTokens !== undefined) params.maxTokens = entry.maxTokens;
  if (entry.stopSequences !== undefined) params.stopSequences = entry.stopSequences;
  return params;
}

/**
 * Resolve an alias to a provider/model target with merged parameters.
 * Follows indirection chains, merging parameters at each step. Inner
 * (more specific) parameters override outer (more general) ones.
 *
 * Throws on unknown aliases, cycles, and excessive indirection depth.
 */
export function resolveAlias(alias: string, aliases: AliasMap): ResolvedAlias {
  const visited = new Set<string>();
  let current = alias;

  // Collect params from each step; later entries override earlier ones.
  const paramChain: ModelParams[] = [];

  for (let depth = 0; depth < MAX_INDIRECTION_DEPTH; depth++) {
    const entry = aliases[current];
    if (entry === undefined) {
      throw new Error(
        `Unknown model alias: "${current}"` +
          (current !== alias ? ` (reached via "${alias}")` : "") +
          `. Available aliases: ${Object.keys(aliases).sort().join(", ")}`,
      );
    }

    // Collect params from this entry (pushed in outer-to-inner order).
    paramChain.push(entryParams(entry));

    const target = entryTarget(entry);

    // If the target contains a "/", it's a provider/model string — resolve it.
    if (target.includes("/")) {
      // Merge params: outer first, inner overrides.
      const merged: ModelParams = {};
      for (const p of paramChain) {
        if (p.temperature !== undefined) merged.temperature = p.temperature;
        if (p.topP !== undefined) merged.topP = p.topP;
        if (p.maxTokens !== undefined) merged.maxTokens = p.maxTokens;
        if (p.stopSequences !== undefined) merged.stopSequences = p.stopSequences;
      }

      log.debug("alias resolved", { alias, target, depth, params: merged });
      return { target: parseTarget(target), params: merged };
    }

    // Otherwise it's indirection to another alias.
    if (visited.has(target)) {
      throw new Error(`Alias cycle detected: "${alias}" → ` + [...visited, target].join(" → "));
    }
    visited.add(current);
    current = target;
  }

  throw new Error(
    `Alias indirection too deep (>${MAX_INDIRECTION_DEPTH}): "${alias}". Check for long chains.`,
  );
}

// ── Map building ─────────────────────────────────────────────────

/**
 * Build the effective alias map: TOML overrides merged on top of defaults.
 * If TOML provides any aliases at all, they replace the defaults entirely
 * (the operator owns the alias set). If TOML provides none, defaults apply.
 */
export function buildAliasMap(tomlAliases: AliasMap | undefined): AliasMap {
  if (tomlAliases && Object.keys(tomlAliases).length > 0) {
    return { ...tomlAliases };
  }
  return { ...DEFAULT_ALIASES };
}
