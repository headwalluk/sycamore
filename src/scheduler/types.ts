/**
 * Scheduler types.
 *
 * Shared across the scheduler core, query module, and runners.
 */

import type { Knex } from "knex";
import type { WorkTracker } from "../lib/work-tracker.js";
import type { AliasMap } from "../providers/aliases.js";
import type { MemoryStrategy } from "../memory/types.js";
import type { CanonicalToolDef } from "../providers/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { CompressionSweepConfig } from "../chat/compression-sweep.js";
import type { AutoTitleConfig } from "../chat/auto-title.js";
import type { ConsolidationConfig } from "../memory/consolidation-executor.js";
import type { ModelCatalogue } from "../providers/catalogue.js";
import type { DirectoryHintInputs } from "../lib/directory-hints.js";

// ── Trigger queue row ────────────────────────────────────────────

export interface TriggerQueueRow {
  id: string;
  kind: string;
  target_kind: string;
  target_id: string;
  payload: string;
  enqueued_at: string;
  not_before: string;
  status: string;
  picked_up_at: string | null;
  processed_at: string | null;
  attempts: number;
  last_error: string | null;
  resulting_turn_id: string | null;
}

// ── Scheduler config ─────────────────────────────────────────────

export interface SchedulerConfig {
  /** Safety-net setInterval cadence in seconds. Default 60. */
  fallbackTickSeconds: number;
  /** Max concurrent LLM dispatches across the node. Default 4. */
  maxConcurrentRuns: number;
  /** Per-consumer LIMIT on due-work queries. Default 50. */
  candidateBudgetPerTick: number;
  /** Seconds to wait for in-flight work on shutdown. Default 30. */
  shutdownGraceSeconds: number;
  /** Max retry attempts per trigger. Default 3. */
  triggerRetryLimit: number;
  /** Base backoff in seconds for trigger retries (exponential). Default 30. */
  triggerRetryBackoffSeconds: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  fallbackTickSeconds: 60,
  maxConcurrentRuns: 4,
  candidateBudgetPerTick: 50,
  shutdownGraceSeconds: 30,
  triggerRetryLimit: 3,
  triggerRetryBackoffSeconds: 30,
};

// ── Dependency injection ─────────────────────────────────────────

/**
 * Dependencies needed by the trigger runner to dispatch a trigger
 * through the Flow A pipeline. Shared shape with the chat route deps.
 */
export interface TriggerRunnerDeps {
  db: Knex;
  /** Post-turn upkeep, tracked so shutdown waits for it. Shared with the chat socket. */
  backgroundWork?: WorkTracker;
  memoryStrategy: MemoryStrategy;
  aliases: AliasMap;
  /** Read live per request so tools registered after startup (e.g. MCP) are visible. */
  getEnabledTools: () => CanonicalToolDef[];
  defaultMaxTokens: number;
  principalId: string;
  /**
   * Tool registry — used by `dispatchWithToolLoop` to look up and
   * execute `tool_use` blocks the model returns. Without this the
   * trigger runner would be a one-shot dispatch that never executes
   * tools — the exact bug that existed before M16.P1.
   */
  toolRegistry: ToolRegistry;
  /** Active memory strategy name, for the conversation watermark and post-turn maintenance. */
  strategyName: string;
  /**
   * Absolute path to the operator's helpers root (`[directories].helpers`).
   * When set, the trigger runner passes it through to `buildChatRequest`
   * so the "Available helpers" system block is injected alongside the
   * always-on "Helper authoring guide" (M31.1).
   */
  helpersRoot?: string;
  /**
   * Conventional locations on this host (Projects, Documents, …).
   * Threaded into the request builder so the directory-hint system
   * block is injected alongside the helpers blocks. See
   * `src/lib/directory-hints.ts`.
   */
  directoryHints?: DirectoryHintInputs;
  /**
   * Absolute path to the address-book directory. Used to load the
   * principal's contact bio so event-driven dispatches get the same operator-context block the chat socket already
   * injects on Flow A (M21 polish, 2026-04-25).
   */
  addressBookDir?: string;
  /**
   * Pre-resolved fallback locale for dispatches where the
   * conversation has no per-row locale set. Walked up from
   * agent.locale → host OS → hard fallback at startup, same as the
   * chat socket and task runner deps. Without this, scheduler
   * dispatches go through buildChatRequest with no `locale`, dropping
   * the locale-hint system block and rendering DOB-derived age dates
   * in the runtime default instead of the operator's preference.
   */
  defaultLocale?: string;
  /**
   * Post-turn maintenance configuration (M27.5). Threaded into
   * `runPostTurnMaintenance` after every successful dispatch so
   * scheduler-originated (event-driven) turns pick up the same compression sweep +
   * auto-title + consolidate-if-needed chain the chat socket already
   * runs.
   */
  shortTermDir: string;
  compressionSweepConfig: CompressionSweepConfig;
  consolidationConfig: ConsolidationConfig;
  autoTitleConfig: AutoTitleConfig;
  /**
   * Model catalogue used by the post-turn maintenance chain to
   * resolve context-relative consolidation thresholds per conversation
   * (M28.6). Optional — absent callers fall back to the config's
   * absolute `thresholdTokens`.
   */
  catalogue?: ModelCatalogue;
  /**
   * When set + `enabled`, every trigger dispatch's canonical request +
   * response (or error) is written to `dir`. Toggled via
   * `[capture].triggers` in `sycamore.toml`. Disabled means the writer
   * is a no-op (zero cost). Parallels the iteration-capture toggle for
   * Flow B.
   */
  capture?: { enabled: boolean; dir: string };
  /**
   * Optional activity tracker (M39). When set, each trigger dispatch is
   * marked in-flight so idle/working + per-turn signals are emitted to
   * the configured consumers (hook / MQTT). Absent → no signals.
   */
  activityTracker?: import("../activity/tracker.js").ActivityTracker;
}
