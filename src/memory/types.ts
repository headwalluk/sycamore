/**
 * Memory system type definitions.
 *
 * See docs/memory.md for the full design:
 * four tiers (soul, core, long-term, short-term), named strategies,
 * consolidation lifecycle, dream process, and the locking model.
 */

// ── Memory blocks ─────────────────────────────────────────────────

/**
 * Cache hint for a memory block. Maps to Anthropic's cache_control
 * and is adapted per provider by the request builder.
 *
 * - `ephemeral` — high reuse, changes rarely (SOUL.md, long-term memory)
 * - `none`      — no caching, changes frequently (short-term memory)
 */
export const CACHE_HINTS = ["ephemeral", "none"] as const;
export type CacheHint = (typeof CACHE_HINTS)[number];

/**
 * A tier of memory, assembled and ready for injection into a system[]
 * block in an LLM request. The request builder consumes these in order.
 */
export interface MemoryBlock {
  /** Which tier this block represents. */
  tier: "soul" | "safety" | "core" | "long-term" | "short-term";

  /** The merged markdown content for this tier. */
  content: string;

  /** Cache hint for the request builder. */
  cacheHint: CacheHint;
}

// ── Scope ─────────────────────────────────────────────────────────

/**
 * Context passed to assembleContext so the strategy can tailor the
 * memory assembly to the dispatch type. Minimal for now — extended
 * as flows land.
 */
export interface MemoryScope {
  /** Which request flow is assembling context. */
  flow: "chat" | "task_iteration" | "handler";
  /**
   * Contact on the other end of this conversation. Populated by the
   * chat request builder from `conversations.contact_id`. When set,
   * strategies that key short-term memory per contact (`standard-2026-04`
   * from M27.6 onwards) read the matching `short-term/<contactId>/`
   * subdir. Absent for task iterations (short-term skipped anyway) and
   * handler flow (no conversation counterpart).
   */
  contactId?: string;
  /**
   * The conversation is the agent's own inner monologue (M50). Strategies
   * that key short-term memory per contact read the `self` bucket
   * (`short-term/self/`) instead of a contact's. Chats never set this, so
   * they never see the monologue's short-term memory; it reaches them only
   * through the dream.
   */
  self?: boolean;
}

/**
 * Short-term bucket for the inner monologue (M50): `short-term/self/`. Sits
 * beside the per-contact buckets, so the dream (which reads every bucket)
 * picks it up with no changes, while no chat reads it.
 */
export const SHORT_TERM_SELF_BUCKET = "self";

// ── Change detection ──────────────────────────────────────────────

/**
 * Snapshot of memory file modification times. Used to detect whether
 * memory has changed since the last request, allowing the request
 * builder to signal cache invalidation to the provider.
 */
/**
 * Summaries produced by a turn-compression pass. Each field is set only
 * if the strategy summarised that field on this call.
 */
export interface TurnCompressionResult {
  triggerSummary?: string;
  assistantBlocksSummary?: string;
  toolResultsSummary?: string;
}

export interface MemorySnapshot {
  /** Combined fingerprint of all memory file mtimes. */
  fingerprint: string;

  /** When this snapshot was taken. */
  takenAt: number;
}

// ── Strategy interface ────────────────────────────────────────────

/**
 * A memory strategy controls how memory is assembled, consolidated,
 * and maintained. Strategies are identified by a unique slug and
 * selected via the MEMORY_STRATEGY config value.
 *
 * See docs/memory.md §"For strategy implementers" for constraints.
 */
export interface MemoryStrategy {
  /** Unique slug identifying this strategy (e.g., "standard-2026-04"). */
  readonly name: string;

  /** One-line description for the startup summary. */
  readonly description: string;

  /**
   * Read memory files and return ordered system blocks with cache hints.
   * Called on every LLM request — must be fast and side-effect-free.
   */
  assembleContext(scope: MemoryScope): Promise<MemoryBlock[]>;

  /**
   * Take a snapshot of memory file state for change detection.
   * Returns a fingerprint that changes when any memory file is modified.
   */
  snapshot(): Promise<MemorySnapshot>;

  /**
   * Extract durable knowledge from a completed conversation and persist
   * to short-term memory. Stubbed until M19.
   */
  consolidateConversation(conversationId: string): Promise<void>;

  /**
   * Extract durable knowledge from a completed task and persist
   * to short-term memory. Stubbed until M19.
   */
  consolidateTask(taskId: string): Promise<void>;

  /**
   * Compress oversized fields on a single turn. Returns whichever of
   * the three fields the strategy decided to summarise; the caller
   * (the sweep loop) is responsible for persisting the result.
   *
   * Fields not returned are left untouched. An empty object means
   * nothing was eligible / nothing needed compressing.
   */
  compressTurn(turnId: string): Promise<TurnCompressionResult>;

  /**
   * Full memory maintenance pass. Runs under the dream lock —
   * no other LLM requests are in flight. Stubbed until M19.
   */
  dream(): Promise<void>;

  /**
   * Whether dream() requires exclusive access (the dream lock).
   * Checked by the scheduler before dispatching dream.
   */
  dreamRequiresExclusiveLock(): boolean;
}
