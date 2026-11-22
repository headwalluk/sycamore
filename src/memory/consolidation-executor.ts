/**
 * Consolidation executor.
 *
 * Orchestrates the conversation → short-term memory consolidation:
 *   1. Reads the current watermark from strategy state
 *   2. Estimates conversation token count
 *   3. Selects turns to consolidate (oldest N to bring size down)
 *   4. Sends them to an LLM with the consolidation prompt
 *   5. Writes the result to a short-term memory file
 *   6. Updates the watermark in strategy state
 */

import { randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import { THINKING_MODES } from "../providers/thinking.js";
import type { CanonicalRequest } from "../providers/types.js";
import { CONVERSATION_ORIGIN } from "../chat/turn-manager.js";
import { estimateConversationTokens } from "./token-estimator.js";
import { SHORT_TERM_SELF_BUCKET } from "./types.js";
import {
  buildConsolidationSystemPrompt,
  formatTurnsForConsolidation,
  type ConsolidationTurn,
} from "./consolidation-prompt.js";

/**
 * Heading written at the top of every short-term file consolidated from the
 * inner monologue (M50), so the dream reads it as the agent's own reflection
 * rather than as a conversation with the person in the user role.
 */
export const MONOLOGUE_SHORT_TERM_HEADING =
  "## Inner monologue\n\n_Your own reflections, from your inner monologue. Not a conversation with anyone._";

interface ShortTermTarget {
  dir: string;
  /** Prepended to the consolidated text, when set. */
  heading?: string;
}

/**
 * Resolve where a conversation's consolidation output goes. The inner
 * monologue (M50) goes to `<root>/self/` with a heading; conversations minted
 * post-M27.3 carry a `contact_id` and get `<root>/<contact_id>/`; legacy
 * conversations with `contact_id = NULL` fall back to the root, preserving
 * the pre-M27.6 layout rather than losing the data.
 */
async function resolveShortTermTarget(
  db: Knex,
  shortTermRoot: string,
  conversationId: string,
): Promise<ShortTermTarget> {
  const row = (await db("conversations")
    .where("id", conversationId)
    .first("contact_id", "origin")) as
    { contact_id: string | null; origin: string | null } | undefined;
  if (row?.origin === CONVERSATION_ORIGIN.monologue) {
    return {
      dir: join(shortTermRoot, SHORT_TERM_SELF_BUCKET),
      heading: MONOLOGUE_SHORT_TERM_HEADING,
    };
  }
  const contactId = row?.contact_id ?? null;
  return { dir: contactId ? join(shortTermRoot, contactId) : shortTermRoot };
}

/** Write one consolidated short-term file. Returns its filename and full path. */
function writeShortTermFile(
  target: ShortTermTarget,
  consolidatedText: string,
): { filename: string; filePath: string } {
  mkdirSync(target.dir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `${timestamp}.md`;
  const body = target.heading ? `${target.heading}\n\n${consolidatedText}` : consolidatedText;
  const filePath = join(target.dir, filename);
  writeFileSync(filePath, body + "\n", "utf-8");
  return { filename, filePath };
}

// ── Types ────────────────────────────────────────────────────────

export interface ConsolidationConfig {
  /** Model alias for consolidation calls (default: "fast"). */
  modelAlias: string;
  /** Temperature for consolidation calls (default: 0.2). */
  temperature: number;
  /**
   * Absolute token threshold — used as the fallback when
   * `thresholdPct` is unset OR the conversation's chat-alias context
   * window isn't known to the catalogue. See M28.6 and
   * `resolveConsolidationThreshold`.
   */
  thresholdTokens: number;
  /**
   * Context-relative threshold as a percentage of the conversation's
   * chat-alias context window. When set and the catalogue knows the
   * alias's ctx, `thresholdPct * ctx / 100` overrides `thresholdTokens`.
   * Absent on legacy configs.
   */
  thresholdPct?: number;
  /** After consolidation, aim for this % of the threshold. */
  targetPct: number;
  /** Always keep at least this many recent turns live, regardless of token target. */
  minKeepTurns: number;
  /** Max tokens for the consolidation response. */
  maxTokens: number;
}

export const DEFAULT_CONSOLIDATION_CONFIG: ConsolidationConfig = {
  modelAlias: "fast",
  temperature: 0.2,
  thresholdTokens: 8000,
  targetPct: 40,
  minKeepTurns: 8,
  maxTokens: 4096,
};

export interface ConsolidationDeps {
  db: Knex;
  aliases: AliasMap;
  shortTermDir: string;
  strategyName: string;
}

/** Result of a consolidation attempt. */
export interface ConsolidationResult {
  /** Whether consolidation actually ran (false if below threshold). */
  consolidated: boolean;
  /** Number of turns consolidated. */
  turnsConsolidated: number;
  /** New watermark sequence number. */
  newWatermark: number;
  /** Estimated tokens before consolidation. */
  tokensBefore: number;
  /** Estimated tokens after consolidation (remaining live turns). */
  tokensAfter: number;
  /** Path to the written short-term file, if any. */
  shortTermFile: string | null;
}

// ── Strategy state helpers ───────────────────────────────────────

interface ConversationState {
  consolidation_watermark: number;
  last_consolidated_at: string | null;
  estimated_tokens_at_consolidation: number | null;
}

/**
 * Read the consolidation watermark for a conversation. Returns 0 if no
 * strategy state exists yet (i.e. consolidation has not run on this
 * conversation). Exported for reuse by M9's genesis-snapshot capture.
 */
export async function getConversationWatermark(
  db: Knex,
  strategyName: string,
  conversationId: string,
): Promise<number> {
  const row = await db("memory_strategy_state")
    .where("strategy_name", strategyName)
    .where("scope_kind", "conversation")
    .where("scope_id", conversationId)
    .first();

  if (!row) return 0;
  const state = JSON.parse(row.state as string) as Partial<ConversationState>;
  return state.consolidation_watermark ?? 0;
}

async function setConversationWatermark(
  db: Knex,
  strategyName: string,
  conversationId: string,
  watermark: number,
  estimatedTokens: number,
): Promise<void> {
  const now = new Date().toISOString();
  const state: ConversationState = {
    consolidation_watermark: watermark,
    last_consolidated_at: now,
    estimated_tokens_at_consolidation: estimatedTokens,
  };

  const existing = await db("memory_strategy_state")
    .where("strategy_name", strategyName)
    .where("scope_kind", "conversation")
    .where("scope_id", conversationId)
    .first();

  if (existing) {
    await db("memory_strategy_state")
      .where("id", existing.id as string)
      .update({ state: JSON.stringify(state), updated_at: now });
  } else {
    await db("memory_strategy_state").insert({
      id: randomUUID(),
      strategy_name: strategyName,
      scope_kind: "conversation",
      scope_id: conversationId,
      state: JSON.stringify(state),
      updated_at: now,
    });
  }
}

// ── Core executor ────────────────────────────────────────────────

/**
 * Check whether a conversation needs consolidation and run it if so.
 *
 * Returns the result indicating what happened. Does not throw —
 * errors are logged and a non-consolidated result is returned.
 */
export async function consolidateIfNeeded(
  deps: ConsolidationDeps,
  config: ConsolidationConfig,
  conversationId: string,
): Promise<ConsolidationResult> {
  const noopResult: ConsolidationResult = {
    consolidated: false,
    turnsConsolidated: 0,
    newWatermark: 0,
    tokensBefore: 0,
    tokensAfter: 0,
    shortTermFile: null,
  };

  try {
    // 1. Get current watermark.
    const watermark = await getConversationWatermark(deps.db, deps.strategyName, conversationId);

    // 2. Estimate current conversation size (turns after watermark).
    const estimate = await estimateConversationTokens(deps.db, conversationId, watermark);

    if (estimate.totalTokens < config.thresholdTokens) {
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    log.info("consolidation triggered", {
      conversationId,
      estimatedTokens: estimate.totalTokens,
      threshold: config.thresholdTokens,
      turnCount: estimate.turnCount,
    });

    // 3. Select turns to consolidate.
    // Target: reduce to ~targetPct% of threshold, but always keep
    // at least minKeepTurns live for conversational continuity.
    const targetTokens = Math.floor(config.thresholdTokens * (config.targetPct / 100));
    let tokensToKeep = 0;
    let keepFromIndex = estimate.perTurn.length;

    // Walk backwards from the newest turn, accumulating tokens to keep.
    for (let i = estimate.perTurn.length - 1; i >= 0; i--) {
      const turnsKept = estimate.perTurn.length - i;

      // Always keep at least minKeepTurns, even if over token target.
      if (turnsKept > config.minKeepTurns) {
        const candidateTokens = tokensToKeep + estimate.perTurn[i].tokens;
        if (candidateTokens > targetTokens) break;
      }

      tokensToKeep += estimate.perTurn[i].tokens;
      keepFromIndex = i;
    }

    // Turns to consolidate = everything before keepFromIndex.
    const turnsToConsolidate = estimate.perTurn.slice(0, keepFromIndex);
    if (turnsToConsolidate.length === 0) {
      log.warn("consolidation: no turns to consolidate after split calculation", {
        conversationId,
      });
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    // Guard: don't consolidate if we'd process too few turns AND the
    // remaining turns already exceed the threshold. This prevents a loop
    // where one very large turn (e.g. a big file_read result) keeps
    // re-triggering consolidation on every subsequent turn. But if there
    // are enough turns to meaningfully consolidate, let it run — the
    // watermark needs to advance so the big turn eventually falls into
    // the consolidation window.
    const MIN_TURNS_TO_CONSOLIDATE = 3;
    if (
      turnsToConsolidate.length < MIN_TURNS_TO_CONSOLIDATE &&
      tokensToKeep >= config.thresholdTokens
    ) {
      log.debug("consolidation: skipping — too few turns and remainder exceeds threshold", {
        conversationId,
        turnsToConsolidate: turnsToConsolidate.length,
        tokensToKeep,
        threshold: config.thresholdTokens,
      });
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    const lastConsolidatedSequence = turnsToConsolidate[turnsToConsolidate.length - 1].sequence;

    // 4. Load the full turn data for consolidation.
    const turns = (await deps
      .db("turns")
      .where("conversation_id", conversationId)
      .where("sequence", ">", watermark)
      .where("sequence", "<=", lastConsolidatedSequence)
      .whereNotNull("completed_at")
      .orderBy("sequence", "asc")
      .select(
        "sequence",
        "trigger",
        "assistant_blocks",
        "tool_results",
        "created_at",
        "completed_at",
      )) as ConsolidationTurn[];

    if (turns.length === 0) {
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    // 5. Build and send the consolidation LLM request.
    const systemPrompt = buildConsolidationSystemPrompt(deps.strategyName);
    const userMessage = formatTurnsForConsolidation(turns);

    const resolved = resolveAlias(config.modelAlias, deps.aliases);
    const provider = getProvider(resolved.target.provider);
    if (!provider) {
      log.error("consolidation: provider not found", {
        provider: resolved.target.provider,
        alias: config.modelAlias,
      });
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    const request: CanonicalRequest = {
      target: resolved.target,
      system: [{ text: systemPrompt }],
      messages: [{ role: "user", content: userMessage }],
      tools: [],
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      thinking: THINKING_MODES.minimal,
    };

    log.debug("consolidation: sending LLM request", {
      conversationId,
      turnsToConsolidate: turns.length,
      model: `${resolved.target.provider}/${resolved.target.model}`,
    });

    const response = await provider.send(request);

    // 6. Extract the text response.
    const textBlocks = response.content.filter((b) => b.type === "text");
    const consolidatedText = textBlocks.map((b) => (b.type === "text" ? b.text : "")).join("\n\n");

    if (consolidatedText.trim().length === 0) {
      log.warn("consolidation: LLM returned empty response", { conversationId });
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    // A summary cut off at max_tokens doesn't cover every turn it was
    // given. Advancing the watermark over all of them would drop the rest
    // from memory, so leave the watermark and try again next time.
    if (response.stopReason === "max_tokens") {
      log.warn("consolidation: summary was cut off at max_tokens; watermark not advanced", {
        conversationId,
        turns: turnsToConsolidate.length,
        maxTokens: config.maxTokens,
      });
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    // 7. Write to short-term memory file: the monologue's `self` bucket,
    //    the contact's subdir (M27.6), or the root for legacy
    //    conversations with contact_id = NULL.
    const target = await resolveShortTermTarget(deps.db, deps.shortTermDir, conversationId);
    const { filename, filePath } = writeShortTermFile(target, consolidatedText);

    // 8. Update watermark.
    const tokensAfter =
      estimate.totalTokens - turnsToConsolidate.reduce((sum, t) => sum + t.tokens, 0);
    await setConversationWatermark(
      deps.db,
      deps.strategyName,
      conversationId,
      lastConsolidatedSequence,
      tokensAfter,
    );

    log.info("consolidation complete", {
      conversationId,
      turnsConsolidated: turns.length,
      newWatermark: lastConsolidatedSequence,
      tokensBefore: estimate.totalTokens,
      tokensAfter,
      file: filename,
      usage: {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      },
    });

    return {
      consolidated: true,
      turnsConsolidated: turns.length,
      newWatermark: lastConsolidatedSequence,
      tokensBefore: estimate.totalTokens,
      tokensAfter,
      shortTermFile: filePath,
    };
  } catch (err) {
    log.error("consolidation failed", { conversationId, error: err });
    return noopResult;
  }
}

// ── Finalization (drain everything) ──────────────────────────────

/**
 * Drain every remaining unconsolidated turn in a conversation into a
 * short-term memory file. Unlike {@link consolidateIfNeeded}, this
 * ignores the token threshold and the `minKeepTurns` floor — the goal
 * is to leave the conversation fully consolidated, not to keep a tail
 * of turns live for continuity.
 *
 * Used at conversation boundaries (currently: `/new` in the chat CLI).
 *
 * No-op if there are no completed turns past the current watermark —
 * caller can use {@link hasUnconsolidatedTurns} to decide whether to
 * surface a "wrapping up..." progress message.
 */
export async function finalizeConversation(
  deps: ConsolidationDeps,
  config: ConsolidationConfig,
  conversationId: string,
): Promise<ConsolidationResult> {
  const noopResult: ConsolidationResult = {
    consolidated: false,
    turnsConsolidated: 0,
    newWatermark: 0,
    tokensBefore: 0,
    tokensAfter: 0,
    shortTermFile: null,
  };

  try {
    const watermark = await getConversationWatermark(deps.db, deps.strategyName, conversationId);
    const estimate = await estimateConversationTokens(deps.db, conversationId, watermark);

    if (estimate.perTurn.length === 0) {
      return { ...noopResult, newWatermark: watermark };
    }

    log.info("finalize triggered", {
      conversationId,
      estimatedTokens: estimate.totalTokens,
      turnCount: estimate.turnCount,
    });

    const lastSequence = estimate.perTurn[estimate.perTurn.length - 1].sequence;

    const turns = (await deps
      .db("turns")
      .where("conversation_id", conversationId)
      .where("sequence", ">", watermark)
      .where("sequence", "<=", lastSequence)
      .whereNotNull("completed_at")
      .orderBy("sequence", "asc")
      .select(
        "sequence",
        "trigger",
        "assistant_blocks",
        "tool_results",
        "created_at",
        "completed_at",
      )) as ConsolidationTurn[];

    if (turns.length === 0) {
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    const systemPrompt = buildConsolidationSystemPrompt(deps.strategyName);
    const userMessage = formatTurnsForConsolidation(turns);

    const resolved = resolveAlias(config.modelAlias, deps.aliases);
    const provider = getProvider(resolved.target.provider);
    if (!provider) {
      log.error("finalize: provider not found", {
        provider: resolved.target.provider,
        alias: config.modelAlias,
      });
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    const request: CanonicalRequest = {
      target: resolved.target,
      system: [{ text: systemPrompt }],
      messages: [{ role: "user", content: userMessage }],
      tools: [],
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      thinking: THINKING_MODES.minimal,
    };

    log.debug("finalize: sending LLM request", {
      conversationId,
      turnsToConsolidate: turns.length,
      model: `${resolved.target.provider}/${resolved.target.model}`,
    });

    const response = await provider.send(request);

    const textBlocks = response.content.filter((b) => b.type === "text");
    const consolidatedText = textBlocks.map((b) => (b.type === "text" ? b.text : "")).join("\n\n");

    if (consolidatedText.trim().length === 0) {
      log.warn("finalize: LLM returned empty response", { conversationId });
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    // Same as consolidation: a cut-off summary doesn't cover the tail.
    if (response.stopReason === "max_tokens") {
      log.warn("finalize: summary was cut off at max_tokens; watermark not advanced", {
        conversationId,
        turns: turns.length,
        maxTokens: config.maxTokens,
      });
      return { ...noopResult, tokensBefore: estimate.totalTokens, newWatermark: watermark };
    }

    // Same target logic as consolidateIfNeeded.
    const target = await resolveShortTermTarget(deps.db, deps.shortTermDir, conversationId);
    const { filename, filePath } = writeShortTermFile(target, consolidatedText);

    await setConversationWatermark(deps.db, deps.strategyName, conversationId, lastSequence, 0);

    log.info("finalize complete", {
      conversationId,
      turnsConsolidated: turns.length,
      newWatermark: lastSequence,
      tokensBefore: estimate.totalTokens,
      file: filename,
      usage: {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      },
    });

    return {
      consolidated: true,
      turnsConsolidated: turns.length,
      newWatermark: lastSequence,
      tokensBefore: estimate.totalTokens,
      tokensAfter: 0,
      shortTermFile: filePath,
    };
  } catch (err) {
    log.error("finalize failed", { conversationId, error: err });
    return noopResult;
  }
}

/** Result of {@link discardConversationTail}. */
export interface DiscardResult {
  /** Completed turns past the old watermark that will never reach memory. */
  turnsDiscarded: number;
  /** The watermark after the discard; unchanged when there was nothing to discard. */
  newWatermark: number;
}

/**
 * Move a conversation's watermark past its unconsolidated tail without
 * writing a short-term file, so those turns never reach memory. The
 * turns themselves stay in the `turns` table: history still shows them,
 * only the path into memory is cut. Moving the watermark (rather than
 * just closing the conversation) is what makes this stick, since any
 * later finalise would otherwise find the tail and fold it in.
 *
 * Turns below the old watermark are untouched. They are already in
 * short-term memory, and possibly dreamed into long-term memory.
 */
export async function discardConversationTail(
  db: Knex,
  strategyName: string,
  conversationId: string,
): Promise<DiscardResult> {
  const watermark = await getConversationWatermark(db, strategyName, conversationId);
  const tail = (await db("turns")
    .where("conversation_id", conversationId)
    .where("sequence", ">", watermark)
    .whereNotNull("completed_at")
    .orderBy("sequence", "asc")
    .select("sequence")) as { sequence: number }[];

  if (tail.length === 0) {
    return { turnsDiscarded: 0, newWatermark: watermark };
  }

  const lastSequence = tail[tail.length - 1].sequence;
  await setConversationWatermark(db, strategyName, conversationId, lastSequence, 0);

  log.info("conversation tail discarded, not folded into memory", {
    conversationId,
    turnsDiscarded: tail.length,
    oldWatermark: watermark,
    newWatermark: lastSequence,
  });

  return { turnsDiscarded: tail.length, newWatermark: lastSequence };
}

/**
 * Return true if the conversation has at least one completed turn past
 * the current consolidation watermark — i.e. {@link finalizeConversation}
 * would do real work. Cheap query, used by the socket server to decide
 * whether to surface a "wrapping up..." progress message before calling
 * finalize.
 */
export async function hasUnconsolidatedTurns(
  db: Knex,
  strategyName: string,
  conversationId: string,
): Promise<boolean> {
  const watermark = await getConversationWatermark(db, strategyName, conversationId);
  const row = await db("turns")
    .where("conversation_id", conversationId)
    .where("sequence", ">", watermark)
    .whereNotNull("completed_at")
    .first("sequence");
  return Boolean(row);
}
