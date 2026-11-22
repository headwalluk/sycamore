/**
 * Per-turn compression sweep.
 *
 * Runs after a turn completes, before the consolidation check. Iterates
 * newest → oldest over completed turns in the conversation and asks the
 * active memory strategy to compress any oversized fields. Writes the
 * resulting summaries back to the turn's shadow columns.
 *
 * The sweep is self-healing: if a pass fails partway through (e.g. the
 * provider is rate-limited), the next post-turn sweep picks up where we
 * stopped. A retry cap on each turn (`compression_attempts`) prevents a
 * pathologically uncompressible turn from burning tokens forever.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import type { MemoryStrategy, TurnCompressionResult } from "../memory/types.js";

export interface CompressionSweepConfig {
  /** Master on/off. When false, sweep is a no-op. */
  enabled: boolean;
  /** Per-turn retry cap. Matches the strategy's maxAttempts default (3). */
  maxAttempts: number;
  /**
   * The N most-recent completed turns (by sequence DESC) are exempt from
   * compression so their raw detail remains available for immediate
   * follow-up turns. Turns age out of the buffer naturally as newer turns
   * complete, at which point the next sweep picks them up. Set to 0 to
   * compress every eligible turn immediately.
   */
  hotBufferSize: number;
}

export const DEFAULT_SWEEP_CONFIG: CompressionSweepConfig = {
  enabled: true,
  maxAttempts: 3,
  hotBufferSize: 3,
};

export interface CompressionSweepDeps {
  db: Knex;
  strategy: MemoryStrategy;
}

interface TurnRow {
  id: string;
  sequence: number;
  compressed_at: string | null;
  compression_attempts: number;
  trigger_summary: string | null;
  assistant_blocks_summary: string | null;
  tool_results_summary: string | null;
}

/**
 * Run a compression sweep over all completed turns in the conversation.
 * Safe to call with no matching turns — it will just return.
 */
export async function compressionSweep(
  deps: CompressionSweepDeps,
  config: CompressionSweepConfig,
  conversationId: string,
): Promise<void> {
  if (!config.enabled) return;

  let turns: TurnRow[];
  try {
    turns = (await deps
      .db("turns")
      .where("conversation_id", conversationId)
      .whereNotNull("completed_at")
      .orderBy("sequence", "desc")
      .select(
        "id",
        "sequence",
        "compressed_at",
        "compression_attempts",
        "trigger_summary",
        "assistant_blocks_summary",
        "tool_results_summary",
      )) as TurnRow[];
  } catch (err) {
    log.error("compression sweep: failed to load turns", { conversationId, error: err });
    return;
  }

  let inspected = 0;
  let compressed = 0;
  let hotBufferSkipped = 0;

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];

    // Hot buffer: exempt the N most-recent completed turns from compression
    // so raw detail stays available for immediate follow-up turns. Rows are
    // already ordered by sequence DESC, so the first N are the hot buffer.
    if (i < config.hotBufferSize) {
      hotBufferSkipped++;
      continue;
    }

    inspected++;

    if (turn.compression_attempts >= config.maxAttempts) {
      log.debug("compression sweep: skipping turn (max attempts reached)", {
        turnId: turn.id,
        attempts: turn.compression_attempts,
      });
      continue;
    }

    // If every summary slot is already populated there's nothing to do.
    // Raw-to-summary is irreversible from the sweep's perspective —
    // we never re-compress a field that already has a summary.
    if (
      turn.trigger_summary !== null &&
      turn.assistant_blocks_summary !== null &&
      turn.tool_results_summary !== null
    ) {
      continue;
    }

    let result: TurnCompressionResult;
    try {
      result = await deps.strategy.compressTurn(turn.id);
    } catch (err) {
      log.warn("compression sweep: compressTurn failed", {
        turnId: turn.id,
        sequence: turn.sequence,
        error: err,
      });
      try {
        await deps.db("turns").where("id", turn.id).increment("compression_attempts", 1);
      } catch (incErr) {
        log.error("compression sweep: failed to increment attempts", {
          turnId: turn.id,
          error: incErr,
        });
      }
      continue;
    }

    const anyWritten =
      result.triggerSummary !== undefined ||
      result.assistantBlocksSummary !== undefined ||
      result.toolResultsSummary !== undefined;

    if (!anyWritten) continue;

    const patch: Record<string, unknown> = {
      compressed_at: new Date().toISOString(),
    };
    if (result.triggerSummary !== undefined) patch.trigger_summary = result.triggerSummary;
    if (result.assistantBlocksSummary !== undefined)
      patch.assistant_blocks_summary = result.assistantBlocksSummary;
    if (result.toolResultsSummary !== undefined)
      patch.tool_results_summary = result.toolResultsSummary;

    try {
      await deps.db("turns").where("id", turn.id).update(patch);
      compressed++;
      log.info("turn compressed", {
        turnId: turn.id,
        sequence: turn.sequence,
        trigger: result.triggerSummary !== undefined,
        assistant: result.assistantBlocksSummary !== undefined,
        toolResults: result.toolResultsSummary !== undefined,
      });
    } catch (err) {
      log.error("compression sweep: failed to persist summaries", {
        turnId: turn.id,
        error: err,
      });
    }
  }

  if (compressed > 0 || inspected > 0 || hotBufferSkipped > 0) {
    log.debug("compression sweep complete", {
      conversationId,
      inspected,
      compressed,
      hotBufferSkipped,
    });
  }
}
