/**
 * Per-conversation consolidation threshold resolution.
 *
 * Consolidation thresholds in Sycamore were originally absolute token
 * counts — fine for an Anthropic-only deployment (200k ctx everywhere)
 * but catastrophic for local aliases routed at an 8k or 32k model. See
 * 2026-04-21 hardware testing where a conversation routed at
 * qwen2:1.5b overflowed immediately because the memory stack was being
 * assembled for Anthropic-scale context.
 *
 * M28.6 adds `[memory.consolidation].threshold_pct` — a percentage of
 * the active conversation's chat-alias context window. This resolver
 * is the single source of truth for "what's this conversation's
 * current consolidation threshold?".
 *
 * Precedence (highest first):
 *   1. `threshold_pct` applied to the conversation's chat-alias
 *      context window, IF both `threshold_pct` is configured AND the
 *      catalogue knows the alias's ctx.
 *   2. `threshold_tokens` — the absolute fallback.
 *
 * Failure modes are soft: if the alias can't be resolved, the
 * catalogue isn't available, or the model's ctx is unknown, we fall
 * back to `threshold_tokens` and log the degradation at debug level.
 * A broken alias lookup shouldn't crash consolidation — the main Flow
 * A path does proper alias validation at startup (M28.5) anyway.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import type { ModelCatalogue } from "../providers/catalogue.js";
import type { ConsolidationConfig } from "./consolidation-executor.js";

/**
 * Compute the consolidation threshold for a conversation. Inspects
 * the conversation's `model_alias` (falling back to the default
 * alias) and asks the catalogue for the resolved model's context
 * window.
 */
export async function resolveConsolidationThreshold(
  db: Knex,
  conversationId: string,
  aliases: AliasMap,
  catalogue: ModelCatalogue | undefined,
  config: ConsolidationConfig,
): Promise<number> {
  const fallback = config.thresholdTokens;

  if (config.thresholdPct === undefined) return fallback;
  if (catalogue === undefined) return fallback;

  const row = (await db("conversations").where("id", conversationId).first("model_alias")) as
    { model_alias: string | null } | undefined;
  const aliasName = row?.model_alias ?? "default";

  let targetId: string;
  try {
    const resolved = resolveAlias(aliasName, aliases);
    targetId = `${resolved.target.provider}/${resolved.target.model}`;
  } catch (err) {
    log.debug("threshold resolver: alias resolution failed, using fallback", {
      conversationId,
      alias: aliasName,
      error: err instanceof Error ? err.message : String(err),
    });
    return fallback;
  }

  const entry = await catalogue.get(targetId);
  if (!entry || entry.contextTokens === undefined) {
    log.debug("threshold resolver: catalogue lacks ctx for model, using fallback", {
      conversationId,
      alias: aliasName,
      target: targetId,
    });
    return fallback;
  }

  const resolved = Math.floor((entry.contextTokens * config.thresholdPct) / 100);
  log.debug("threshold resolver: pct applied", {
    conversationId,
    alias: aliasName,
    target: targetId,
    contextTokens: entry.contextTokens,
    pct: config.thresholdPct,
    thresholdTokens: resolved,
  });
  return resolved;
}
