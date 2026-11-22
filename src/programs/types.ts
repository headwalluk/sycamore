/**
 * Types for the unified `programs` model (M46.1).
 *
 * Two layers, per house convention:
 *   - `*Row` types mirror the DB columns exactly (snake_case; JSON columns are
 *     `string`). Queries return these.
 *   - Domain types (`Program`, `ProgramSchedule`, …) are the parsed, typed view
 *     (`parseProgramRow` turns a row into one).
 */

// ── Enums (as const, per house style) ────────────────────────────────────

/** Run shape — how a program terminates / re-runs. */
export const PROGRAM_SHAPES = ["recurring", "queue_drain", "once"] as const;
export type ProgramShape = (typeof PROGRAM_SHAPES)[number];

/**
 * Schedule discriminator. `daydream` (M50.1) has no timing of its own: the
 * daydream timer fires it when the agent has been idle for a while.
 */
export const SCHEDULE_KINDS = ["interval", "cron", "once", "daydream"] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

/** Lifecycle status. `completed` is meaningful only for once/until-done. */
export const PROGRAM_STATUSES = [
  "active",
  "paused",
  "blocked",
  "completed",
  "cancelled",
  "failed",
] as const;
export type ProgramStatus = (typeof PROGRAM_STATUSES)[number];

/** Statuses from which a program will not run again without operator action. */
export const TERMINAL_PROGRAM_STATUSES: readonly ProgramStatus[] = [
  "completed",
  "cancelled",
  "failed",
];

/** Whether a run's assistant turn auto-forwards to the owner. */
export const DELIVERY_MODES = ["auto", "silent"] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

/**
 * Default tool-loop round cap for a program iteration when the program carries
 * no explicit `maxToolRounds`. Matches the old task-iteration cap (50) — a
 * program is task-like iterative work, not a conversational turn (whose default
 * is the far lower `DEFAULT_MAX_TOOL_ROUNDS`). Compute-heavy programs (codebase
 * analysis) set a higher per-program value; see `PROGRAM_MAX_TOOL_ROUNDS_CEILING`.
 */
export const PROGRAM_ITERATION_MAX_TOOL_ROUNDS = 50;

/**
 * Hard upper bound on a program's `maxToolRounds`. Guards the wallet: an agent
 * setting its own program's cap (via `program_update`) can't hand itself an
 * effectively-unbounded tool budget. Requests above this clamp to it.
 */
export const PROGRAM_MAX_TOOL_ROUNDS_CEILING = 250;

/**
 * Where a program's runs happen (M50). `ephemeral`: a fresh conversation per
 * run. `monologue`: the agent's persistent inner monologue, which reads the
 * agent's unread self notes and is remembered like a chat.
 */
export const PROGRAM_CONVERSATION_MODES = ["ephemeral", "monologue"] as const;
export type ProgramConversationMode = (typeof PROGRAM_CONVERSATION_MODES)[number];

/** Outcome of a single run. */
export const PROGRAM_RUN_STATUSES = ["ok", "failed", "skipped"] as const;
export type ProgramRunStatus = (typeof PROGRAM_RUN_STATUSES)[number];

/**
 * The control-plane feedback a single iteration emits to steer the next one —
 * the typed channel an iteration uses to manage *itself* (distinct from the
 * external `program_*` management tools). Emitted by the `program_directive`
 * tool, applied deterministically by the executor after the run. Every field
 * is optional; an absent field leaves that aspect unchanged.
 *
 * Deliberately cannot rewrite the program's configured schedule/cadence —
 * `nextIntervalSeconds` is a one-off override of the *next gap* only. Permanent
 * timing edits stay operator/chat-side (`program_update`).
 */
export interface ProgramDirective {
  /** Change the effective model for subsequent runs (e.g. escalate on failure). */
  nextModel?: string;
  /** One-off override of the gap before the next run (e.g. "retry in 60s"). */
  nextIntervalSeconds?: number;
  /** Park the program — queue-drain emptied, or the agent chose to pause. */
  pause?: boolean;
  /** Declare an until-done program finished (terminal). */
  complete?: boolean;
  /** Merge into the control-plane scratch (`vars`). */
  vars?: Record<string, unknown>;
}

// ── Schedule (tagged union) ──────────────────────────────────────────────

/**
 * When the next iteration runs. `interval` is finish-to-start (can't overlap);
 * `cron` is wall-clock (overrun → skip); `once` is a single instant;
 * `daydream` has no `next_run_at` at all, because the daydream timer picks it
 * when the agent is idle (M50.1).
 */
export type ProgramSchedule =
  | { kind: "interval"; intervalSeconds: number }
  | { kind: "cron"; cronExpression: string; timezone: string }
  | { kind: "once"; runAt: string }
  | { kind: "daydream" };

// ── Row types (DB columns; JSON as string) ───────────────────────────────

export interface ProgramRow {
  id: string;
  owner_principal_id: string;
  parent_conversation_id: string | null;
  parent_turn_id: string | null;
  name: string;
  description: string | null;
  prompt: string;
  shape: string;
  schedule_kind: string;
  interval_seconds: number | null;
  cron_expression: string | null;
  timezone: string | null;
  run_at: string | null;
  model_alias: string;
  allowed_tools: string | null; // JSON array, or null = global default tools
  max_iteration_seconds: number;
  max_tool_rounds: number | null; // null = use PROGRAM_ITERATION_MAX_TOOL_ROUNDS
  workspace_path: string | null;
  delivery_mode: string;
  conversation_mode: string;
  /** Skip rule (M50.1): null = the default for the conversation mode. SQLite returns 0/1. */
  skip_when_no_notes: boolean | number | null;
  status: string;
  running_since: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  run_count: number;
  vars: string; // JSON object
  metadata: string; // JSON object
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface ProgramRunRow {
  id: string;
  program_id: string;
  sequence: number;
  status: string;
  started_at: string;
  ended_at: string | null;
  model_alias: string | null;
  usage: string | null; // JSON
  error: string | null;
  conversation_id: string | null;
  resulting_turn_id: string | null;
  delivered: number | null; // 0 | 1 | null
  summary: string | null;
  /** Started by the daydream timer (M50.1). SQLite returns 0/1. */
  daydream: boolean | number;
  created_at: string;
}

// ── Domain (parsed) types ────────────────────────────────────────────────

/** The parsed view of a program row (JSON parsed, schedule reconstructed). */
export interface Program {
  id: string;
  ownerPrincipalId: string;
  parentConversationId: string | null;
  parentTurnId: string | null;
  name: string;
  description: string | null;
  prompt: string;
  shape: ProgramShape;
  schedule: ProgramSchedule;
  modelAlias: string;
  /** Explicit tool list, or `null` = use the global default tool set. */
  allowedTools: string[] | null;
  maxIterationSeconds: number;
  /** Per-program tool-loop round cap, or `null` = use the program default. */
  maxToolRounds: number | null;
  workspacePath: string | null;
  deliveryMode: DeliveryMode;
  /** Where each run happens: a fresh conversation, or the inner monologue (M50). */
  conversationMode: ProgramConversationMode;
  /**
   * Skip a run when there are no unread notes (M50.1). `null` = the default for
   * the conversation mode (on for monologue, off otherwise); see
   * `resolveSkipWhenNoNotes`.
   */
  skipWhenNoNotes: boolean | null;
  status: ProgramStatus;
  runningSince: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  runCount: number;
  vars: Record<string, unknown>;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// ── Inputs / filters ─────────────────────────────────────────────────────

export interface CreateProgramInput {
  ownerPrincipalId: string;
  name: string;
  prompt: string;
  schedule: ProgramSchedule;
  modelAlias: string;
  shape?: ProgramShape; // default "recurring"
  description?: string | null;
  /** Explicit tool list; null/undefined = use the global default tool set. */
  allowedTools?: string[] | null;
  maxIterationSeconds?: number; // default 600
  /** Per-program tool-loop round cap; null/undefined = program default. */
  maxToolRounds?: number | null;
  /** Where each run happens. Default `ephemeral`. */
  conversationMode?: ProgramConversationMode;
  /** Skip rule; null/undefined = the default for the conversation mode. */
  skipWhenNoNotes?: boolean | null;
  workspacePath?: string | null;
  deliveryMode?: DeliveryMode; // default "auto"
  status?: ProgramStatus; // default "active"
  nextRunAt?: string | null;
  parentConversationId?: string | null;
  parentTurnId?: string | null;
  vars?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface ProgramListFilter {
  status?: ProgramStatus[];
  ownerPrincipalId?: string;
  shape?: ProgramShape[];
  limit?: number;
}

/** A completed (or skipped) run to record into `program_runs`. */
export interface RecordRunInput {
  programId: string;
  status: ProgramRunStatus;
  startedAt: string;
  endedAt?: string | null;
  modelAlias?: string | null;
  usage?: Record<string, unknown> | null;
  error?: string | null;
  conversationId?: string | null;
  resultingTurnId?: string | null;
  delivered?: boolean | null;
  summary?: string | null;
  /** Started by the daydream timer. Default false. */
  daydream?: boolean;
}
