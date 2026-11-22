/**
 * Program-management tools (M46.1).
 *
 * The chat-side surface for in-conversation program management — the unified
 * successor to the cron_* and task_* management tools:
 *
 *   - program_create : spawn a new program, owned by the calling principal.
 *   - program_list   : read-only inventory.
 *   - program_show   : read-only detail.
 *   - program_pause  : park an active program (reversible).
 *   - program_resume : resume a paused program, recomputing its next run.
 *   - program_cancel : terminate a program for good (terminal).
 *
 * TIMING TERMINOLOGY IS STRICT:
 *   - a SCHEDULE is a crontab expression anchored to the WALL CLOCK
 *     (`schedule`, schedule_kind "cron"); an overrun skips the missed mark.
 *   - a CADENCE is a FINISH-TO-START interval (`cadence_seconds`, schedule_kind
 *     "interval"); two iterations can never overlap.
 * They are different clocks. Never describe one in the other's terms.
 *   - a DAYDREAM (schedule_kind "daydream", M50.1) has no clock at all: the
 *     daydream timer runs it when the agent has been idle for a while.
 *
 * Program _deletion_ is deliberately not exposed: the agent can pause/cancel,
 * but hard removal stays with the operator (admin CLI).
 */

import type { Knex } from "knex";
import { formatLocalTime, formatRelativeTime } from "../lib/local-time.js";
import {
  TOOL_TIMES_DESCRIPTION,
  asOf,
  localOrNull,
  relativeOrNull,
} from "../tools/result-times.js";
import type { Tool, ToolContext, ToolResult } from "../tools/types.js";
import {
  PROGRAM_ITERATION_MAX_TOOL_ROUNDS,
  PROGRAM_MAX_TOOL_ROUNDS_CEILING,
  PROGRAM_CONVERSATION_MODES,
  type ProgramRow,
  type ProgramShape,
} from "./types.js";
import {
  createProgram,
  getProgram,
  listPrograms,
  parseProgramRow,
  updateProgram,
  updateProgramNextRun,
  updateProgramStatus,
} from "./queries.js";
import { isTerminalStatus, recomputeNextRun } from "./operations.js";
import { describeNextRun } from "./run-times.js";
import { resolveSkipWhenNoNotes } from "./skip.js";
import {
  DEFAULT_MAX_ITERATION_SECONDS,
  DEFAULT_MODEL_ALIAS,
  MIN_CADENCE_SECONDS,
  PROMPT_BYTE_CAP,
  buildProgramCreate,
  buildProgramUpdate,
  hasAnyUpdateField,
  noUpdateFieldsError,
  programTimingSummary,
  type ProgramCreateInput,
  type ProgramUpdateInput,
} from "./config-input.js";

export type { ProgramCreateInput, ProgramUpdateInput } from "./config-input.js";

// ── Descriptions ──────────────────────────────────────────────────

const CONVERSATION_MODE_DESCRIPTION =
  "Where each run happens. 'ephemeral' (default): a fresh conversation per run, forgotten " +
  "afterwards. 'monologue': your persistent inner monologue, which reads the notes you left " +
  "with note_to_self and is remembered like a chat. Monologue programs are always silent, " +
  "and need the operator to have turned on [monologue] in sycamore.toml.";

const DAYDREAM_DESCRIPTION =
  "Set true to run this program when you're idle, instead of on a clock. The daydream timer fires " +
  "one daydream program at a time, least recently run first, only after a spell with no human " +
  "conversation, within the operator's daydream periods and daily cap. For non-urgent work: " +
  "reflection, checking a feed, slowly working through a backlog. Anything that must run on time " +
  "(a morning digest, a reminder) needs schedule, cadence_seconds or run_at instead. Mutually " +
  "exclusive with those, and needs the operator to have turned on [daydream] in sycamore.toml.";

const SKIP_WHEN_NO_NOTES_DESCRIPTION =
  "Skip a run, at no cost, when there are no unread notes from note_to_self. Defaults to true for " +
  "monologue programs (reflecting on no notes is waste) and false otherwise. Set false for a " +
  "monologue program that has other work to do, such as checking a feed.";

// ── Context validation ────────────────────────────────────────────

interface OwnershipCtx {
  db: Knex;
  principalId: string;
}

function requireOwnershipCtx(
  ctx: ToolContext,
): { ok: true; value: OwnershipCtx } | { ok: false; error: ToolResult<never> } {
  if (!ctx.db || !ctx.principalId) {
    return {
      ok: false,
      error: {
        success: false,
        content: undefined as never,
        error: {
          code: "NO_OWNERSHIP_CONTEXT",
          message:
            "This tool requires db + principalId in its ToolContext. " +
            "Callable from a conversation, task iteration, or handler dispatch — " +
            "but not from an unauthenticated context.",
        },
      },
    };
  }
  return { ok: true, value: { db: ctx.db, principalId: ctx.principalId } };
}

/**
 * Look up a program by exact id or unique short-id prefix. Returns the row, an
 * "ambiguous" error, or null when no program matches.
 */
async function resolveProgram(
  db: Knex,
  idOrPrefix: string,
): Promise<{ ok: true; row: ProgramRow } | { ok: false; error: ToolResult<never> } | null> {
  const exact = await getProgram(db, idOrPrefix);
  if (exact) return { ok: true, row: exact };

  const candidates = (await db("programs")
    .where("id", "like", `${idOrPrefix}%`)
    .select("*")) as ProgramRow[];
  if (candidates.length === 1) return { ok: true, row: candidates[0] };
  if (candidates.length > 1) {
    return {
      ok: false,
      error: {
        success: false,
        content: undefined as never,
        error: {
          code: "AMBIGUOUS_ID",
          message: `Program id prefix "${idOrPrefix}" matches ${candidates.length} programs. Use a longer prefix or the full id.`,
        },
      },
    };
  }
  return null;
}

function ownershipDeniedResult<T>(): ToolResult<T> {
  return {
    success: false,
    content: undefined as unknown as T,
    error: {
      code: "PERMISSION_DENIED",
      message:
        "Program is owned by a different principal. Only the owner can manage it from within a conversation. The operator can override via the admin CLI.",
    },
  };
}

function notFoundResult<T>(idOrPrefix: string): ToolResult<T> {
  return {
    success: false,
    content: undefined as unknown as T,
    error: { code: "PROGRAM_NOT_FOUND", message: `Program "${idOrPrefix}" not found.` },
  };
}

// ── program_create ───────────────────────────────────────────────

export interface ProgramCreateOutput {
  program_id: string;
  name: string;
  shape: ProgramShape;
  timing_summary: string;
  /** Null for a daydream program: the daydream timer picks it, nothing is scheduled. */
  next_run_at: string | null;
  next_run_local: string | null;
  next_run_relative: string | null;
  /** Local time of this call: what `*_relative` is relative to. */
  as_of: string;
}

function createErrorContent(code: string, message: string): ToolResult<ProgramCreateOutput> {
  return {
    success: false,
    content: {
      program_id: "",
      name: "",
      shape: "recurring",
      timing_summary: "",
      next_run_at: "",
      next_run_local: null,
      next_run_relative: null,
      as_of: "",
    },
    error: { code, message },
  };
}

export const programCreateTool: Tool<ProgramCreateInput, ProgramCreateOutput> = {
  name: "program_create",
  description:
    "Create a program — a prompt the agent runs for you in the future, in its own conversation on its " +
    "own model. The unified replacement for crons and tasks. Specify EXACTLY ONE timing: " +
    "`schedule` (a crontab expression = a wall-clock SCHEDULE, e.g. '0 7 * * 1-5' = 7am weekdays); " +
    "`cadence_seconds` (a finish-to-start CADENCE = wait N seconds AFTER each run finishes, so two runs " +
    "never overlap); `run_at` (a one-shot ISO-8601 instant — a single reminder, then it completes); or " +
    "`daydream: true` (no clock: run when you've been idle for a while, one daydream program at a " +
    "time, within the operator's daily cap). " +
    "Schedule and cadence are different clocks: a schedule is anchored to the wall clock (an overrun skips " +
    "the missed mark); a cadence measures the gap between a run finishing and the next starting. Use a " +
    "schedule for 'every morning at 7'; a cadence for 'keep checking, ~hourly, but never pile up'; a " +
    "run_at for 'remind me at 18:30'; daydream for non-urgent work with no deadline (reflecting on your " +
    "notes, checking a feed, a slow backlog) — prefer it over a fast cadence for such work, because it " +
    "only runs when you're free and costs nothing when there's nothing to do. Never use daydream for " +
    "anything that must happen on time. The program is owned by the calling principal.",
  input_schema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Short human-readable name. Shown in program_list." },
      prompt: {
        type: "string",
        description:
          "The text injected into the program's conversation on every run. Treat it like a message your " +
          `future-self reads each iteration. Keep it focused; don't embed secrets. Max ${PROMPT_BYTE_CAP} bytes.`,
      },
      schedule: {
        type: "string",
        description:
          "Wall-clock SCHEDULE: a 5-field crontab expression (minute hour day month weekday), e.g. " +
          "'0 * * * *' (top of every hour) or '0 6 * * 1-5' (6am weekdays). Anchored to the wall clock; " +
          "an overrun skips the missed mark. Floor: once per minute. Mutually exclusive with cadence_seconds / run_at / daydream.",
      },
      cadence_seconds: {
        type: "integer",
        description:
          "Finish-to-start CADENCE: wait this many seconds AFTER each run finishes before the next starts " +
          `(two runs can never overlap). e.g. 3600 = roughly hourly, self-pacing. Floor ${MIN_CADENCE_SECONDS}s. ` +
          "Mutually exclusive with schedule / run_at / daydream.",
      },
      run_at: {
        type: "string",
        description:
          "One-shot instant (ISO-8601, e.g. '2026-07-01T09:00:00Z'). The program fires once at this time, " +
          "delivers, and completes. Use for reminders. Mutually exclusive with schedule / cadence_seconds / daydream.",
      },
      daydream: {
        type: "boolean",
        description: DAYDREAM_DESCRIPTION,
      },
      shape: {
        type: "string",
        enum: ["recurring", "queue_drain", "once"],
        description:
          "Run shape. Defaults to 'once' for run_at, else 'recurring'. 'queue_drain' is for programs that " +
          "work through a refillable queue and pause themselves when it's empty.",
      },
      description: {
        type: "string",
        description: "Optional longer description, shown by program_show.",
      },
      model_alias: {
        type: "string",
        description: `Model alias each run uses. Default '${DEFAULT_MODEL_ALIAS}'. Pick a stronger alias only when judgement is genuinely required — every run costs tokens.`,
      },
      timezone: {
        type: "string",
        description:
          "IANA timezone for a `schedule` (cron) program, e.g. 'Europe/London'. Ignored for cadence/run_at. Defaults to the host timezone, falling back to UTC.",
      },
      allowed_tools: {
        type: "array",
        items: { type: "string" },
        description:
          "Optional restriction on which tools each run may call. Omit to use the global enabled set.",
      },
      delivery_mode: {
        type: "string",
        enum: ["auto", "silent"],
        description:
          "Whether each run's reply is the deliverable. 'auto' (default): the reply is what the owner " +
          "wants (a digest, a reminder). 'silent': the run's tool calls (sending email, writing a file) " +
          "are the deliverable. Today both modes leave the reply in the program's conversation; nothing " +
          "pushes it to the owner yet. Pick 'silent' for side-effect work.",
      },
      conversation_mode: {
        type: "string",
        enum: [...PROGRAM_CONVERSATION_MODES],
        description: CONVERSATION_MODE_DESCRIPTION,
      },
      skip_when_no_notes: {
        type: "boolean",
        description: SKIP_WHEN_NO_NOTES_DESCRIPTION,
      },
      max_iteration_seconds: {
        type: "integer",
        description: `Per-run wall-clock timeout. Default ${DEFAULT_MAX_ITERATION_SECONDS}s.`,
      },
      max_tool_rounds: {
        type: "integer",
        description:
          `Per-run tool-loop round cap: how many tool-use rounds one iteration may take before it is ` +
          `force-terminated. Default ${PROGRAM_ITERATION_MAX_TOOL_ROUNDS}; raise for compute-heavy work ` +
          `(codebase analysis) up to ${PROGRAM_MAX_TOOL_ROUNDS_CEILING}. An iteration that hits the cap ` +
          `is auto-blocked (it can't finish in the budget), so size this to the work.`,
      },
      workspace_path: {
        type: "string",
        description:
          "Optional absolute path to a workspace directory the program uses for state across runs (queue files, last-digest, findings).",
      },
    },
    required: ["name", "prompt"],
  },
  category: "control",
  capability_tags: [],
  required_scopes: [],
  available_in: ["conversation"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return { name: this.name, description: this.description, input_schema: this.input_schema };
  },

  async handler(input, ctx): Promise<ToolResult<ProgramCreateOutput>> {
    const resolved = requireOwnershipCtx(ctx);
    if (!resolved.ok) return resolved.error;
    const { db, principalId } = resolved.value;

    const built = buildProgramCreate(input);
    if (!built.ok) return createErrorContent(built.error.code, built.error.message);
    const created = built.value;

    const { id } = await createProgram(db, {
      ...created.fields,
      ownerPrincipalId: principalId,
      parentConversationId: ctx.conversation?.id ?? null,
      parentTurnId: ctx.conversation?.turnId ?? null,
    });

    const now = new Date();
    return {
      success: true,
      content: {
        program_id: id,
        name: created.name,
        shape: created.shape,
        timing_summary: created.timingSummary,
        next_run_at: created.nextRunAt,
        next_run_local: localOrNull(created.nextRunAt),
        next_run_relative: describeNextRun(created.nextRunAt, null, now),
        as_of: asOf(now),
      },
    };
  },
};

// ── program_list ─────────────────────────────────────────────────

export interface ProgramListInput {
  include_terminal?: boolean;
  include_all_principals?: boolean;
  limit?: number;
}

export interface ProgramListOutput {
  programs: Array<{
    id: string;
    name: string;
    shape: ProgramShape;
    timing: string;
    status: string;
    model_alias: string;
    run_count: number;
    last_run_at: string | null;
    last_run_local: string | null;
    last_run_relative: string | null;
    last_status: string | null;
    /** Set while a run is in progress. */
    running_since: string | null;
    running_since_local: string | null;
    running_since_relative: string | null;
    next_run_at: string | null;
    next_run_local: string | null;
    /** "in 4 minutes", or "running now", "due now", "overdue by 6 minutes" once past. */
    next_run_relative: string | null;
  }>;
  /** Local time of this call: what `*_relative` is relative to. */
  as_of: string;
}

export const programListTool: Tool<ProgramListInput, ProgramListOutput> = {
  name: "program_list",
  description:
    "List programs owned by the calling principal. Returns id, name, shape, timing (a cron schedule, an " +
    "Ns cadence, a one-shot time, or 'daydream'), status, model, run count, and last/next run. Use this for 'what " +
    "programs do I have?' or to check whether one already exists before creating a duplicate. By default " +
    "terminal programs (completed/cancelled/failed) are hidden; pass include_terminal=true to see them. " +
    TOOL_TIMES_DESCRIPTION,
  input_schema: {
    type: "object",
    properties: {
      include_terminal: {
        type: "boolean",
        description: "If true, include completed/cancelled/failed programs. Default false.",
      },
      include_all_principals: {
        type: "boolean",
        description: "If true, include programs owned by other principals. Default false.",
      },
      limit: { type: "integer", description: "Max rows to return. Default 50, max 500." },
    },
  },
  category: "introspection",
  capability_tags: [],
  required_scopes: [],
  available_in: ["conversation", "task_iteration", "handler"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return { name: this.name, description: this.description, input_schema: this.input_schema };
  },

  async handler(input, ctx): Promise<ToolResult<ProgramListOutput>> {
    const resolved = requireOwnershipCtx(ctx);
    if (!resolved.ok) return resolved.error;
    const { db, principalId } = resolved.value;

    const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
    const rows = await listPrograms(db, {
      ownerPrincipalId: input.include_all_principals ? undefined : principalId,
      status: input.include_terminal ? undefined : ["active", "paused", "blocked"],
      limit,
    });

    const now = new Date();
    return {
      success: true,
      content: {
        programs: rows.map((r) => {
          const prog = parseProgramRow(r);
          return {
            id: prog.id,
            name: prog.name,
            shape: prog.shape,
            timing: programTimingSummary(prog.schedule),
            status: prog.status,
            model_alias: prog.modelAlias,
            run_count: prog.runCount,
            last_run_at: prog.lastRunAt,
            last_run_local: localOrNull(prog.lastRunAt),
            last_run_relative: relativeOrNull(prog.lastRunAt, now),
            last_status: prog.lastStatus,
            running_since: prog.runningSince,
            running_since_local: localOrNull(prog.runningSince),
            running_since_relative: relativeOrNull(prog.runningSince, now),
            next_run_at: prog.nextRunAt,
            next_run_local: localOrNull(prog.nextRunAt),
            next_run_relative: describeNextRun(prog.nextRunAt, prog.runningSince, now),
          };
        }),
        as_of: asOf(now),
      },
    };
  },
};

// ── program_show ─────────────────────────────────────────────────

export interface ProgramShowInput {
  id: string;
}

export interface ProgramShowOutput {
  id: string;
  name: string;
  description: string | null;
  shape: ProgramShape;
  timing: string;
  status: string;
  prompt: string;
  model_alias: string;
  allowed_tools: string[] | null;
  delivery_mode: string;
  conversation_mode: string;
  /** The stored skip rule; null = the conversation-mode default. */
  skip_when_no_notes: boolean | null;
  /** Whether runs are actually skipped when there are no unread notes. */
  skip_when_no_notes_effective: boolean;
  max_tool_rounds: number | null;
  workspace_path: string | null;
  run_count: number;
  last_run_at: string | null;
  last_run_local: string | null;
  last_run_relative: string | null;
  last_status: string | null;
  /** Set while a run is in progress. */
  running_since: string | null;
  running_since_local: string | null;
  running_since_relative: string | null;
  next_run_at: string | null;
  next_run_local: string | null;
  /** "in 4 minutes", or "running now", "due now", "overdue by 6 minutes" once past. */
  next_run_relative: string | null;
  created_at: string;
  created_local: string;
  created_relative: string;
  completed_at: string | null;
  completed_local: string | null;
  completed_relative: string | null;
  /** Local time of this call: what `*_relative` is relative to. */
  as_of: string;
}

export const programShowTool: Tool<ProgramShowInput, ProgramShowOutput> = {
  name: "program_show",
  description:
    "Show full details of one program — its prompt, timing, model, allowed tools, delivery mode, run " +
    "count, and last/next run. Use the program id (or unique prefix) from program_list. The calling " +
    "principal can only inspect their own programs. " +
    TOOL_TIMES_DESCRIPTION,
  input_schema: {
    type: "object",
    properties: { id: { type: "string", description: "Program id (or unique short-id prefix)." } },
    required: ["id"],
  },
  category: "introspection",
  capability_tags: [],
  required_scopes: [],
  available_in: ["conversation", "task_iteration", "handler"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return { name: this.name, description: this.description, input_schema: this.input_schema };
  },

  async handler(input, ctx): Promise<ToolResult<ProgramShowOutput>> {
    const resolved = requireOwnershipCtx(ctx);
    if (!resolved.ok) return resolved.error;
    const { db, principalId } = resolved.value;

    const lookup = await resolveProgram(db, input.id);
    if (lookup === null) return notFoundResult<ProgramShowOutput>(input.id);
    if (!lookup.ok) return lookup.error;
    if (lookup.row.owner_principal_id !== principalId) {
      return ownershipDeniedResult<ProgramShowOutput>();
    }

    const prog = parseProgramRow(lookup.row);
    const now = new Date();
    return {
      success: true,
      content: {
        id: prog.id,
        name: prog.name,
        description: prog.description,
        shape: prog.shape,
        timing: programTimingSummary(prog.schedule),
        status: prog.status,
        prompt: prog.prompt,
        model_alias: prog.modelAlias,
        allowed_tools: prog.allowedTools,
        delivery_mode: prog.deliveryMode,
        conversation_mode: prog.conversationMode,
        skip_when_no_notes: prog.skipWhenNoNotes,
        skip_when_no_notes_effective: resolveSkipWhenNoNotes(prog),
        max_tool_rounds: prog.maxToolRounds,
        workspace_path: prog.workspacePath,
        run_count: prog.runCount,
        last_run_at: prog.lastRunAt,
        last_run_local: localOrNull(prog.lastRunAt),
        last_run_relative: relativeOrNull(prog.lastRunAt, now),
        last_status: prog.lastStatus,
        running_since: prog.runningSince,
        running_since_local: localOrNull(prog.runningSince),
        running_since_relative: relativeOrNull(prog.runningSince, now),
        next_run_at: prog.nextRunAt,
        next_run_local: localOrNull(prog.nextRunAt),
        next_run_relative: describeNextRun(prog.nextRunAt, prog.runningSince, now),
        created_at: prog.createdAt,
        created_local: formatLocalTime(prog.createdAt),
        created_relative: formatRelativeTime(prog.createdAt, now),
        completed_at: prog.completedAt,
        completed_local: localOrNull(prog.completedAt),
        completed_relative: relativeOrNull(prog.completedAt, now),
        as_of: asOf(now),
      },
    };
  },
};

// ── program_pause / program_resume / program_cancel ──────────────

export interface ProgramStateInput {
  id: string;
}

export interface ProgramStateOutput {
  id: string;
  name: string;
  status: string;
  next_run_at: string | null;
  next_run_local: string | null;
  next_run_relative: string | null;
  /** "applied" when state changed; "no_op" when already in the requested state. */
  status_change: "applied" | "no_op";
  /** Local time of this call: what `*_relative` is relative to. */
  as_of: string;
}

function stateErrorContent(code: string, message: string): ToolResult<ProgramStateOutput> {
  return {
    success: false,
    content: {
      id: "",
      name: "",
      status: "",
      next_run_at: null,
      next_run_local: null,
      next_run_relative: null,
      status_change: "no_op",
      as_of: "",
    },
    error: { code, message },
  };
}

/** A successful pause/resume/cancel result, with the next run's times. */
function stateResult(
  row: ProgramRow,
  status: string,
  nextRunAt: string | null,
  statusChange: ProgramStateOutput["status_change"],
): ToolResult<ProgramStateOutput> {
  const now = new Date();
  return {
    success: true,
    content: {
      id: row.id,
      name: row.name,
      status,
      next_run_at: nextRunAt,
      next_run_local: localOrNull(nextRunAt),
      next_run_relative: describeNextRun(nextRunAt, row.running_since, now),
      status_change: statusChange,
      as_of: asOf(now),
    },
  };
}

export const programPauseTool: Tool<ProgramStateInput, ProgramStateOutput> = {
  name: "program_pause",
  description:
    "Pause an active program without losing its prompt or timing. It stays in the database; the " +
    "scheduler skips it until program_resume. Use for 'pause my digest until Monday'. A terminal " +
    "(completed/cancelled/failed) program cannot be paused.",
  input_schema: {
    type: "object",
    properties: { id: { type: "string", description: "Program id (or unique short-id prefix)." } },
    required: ["id"],
  },
  category: "control",
  capability_tags: [],
  required_scopes: [],
  available_in: ["conversation"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return { name: this.name, description: this.description, input_schema: this.input_schema };
  },

  async handler(input, ctx): Promise<ToolResult<ProgramStateOutput>> {
    const resolved = requireOwnershipCtx(ctx);
    if (!resolved.ok) return resolved.error;
    const { db, principalId } = resolved.value;

    const lookup = await resolveProgram(db, input.id);
    if (lookup === null) return notFoundResult<ProgramStateOutput>(input.id);
    if (!lookup.ok) return lookup.error;
    const row = lookup.row;
    if (row.owner_principal_id !== principalId) return ownershipDeniedResult<ProgramStateOutput>();

    if (isTerminalStatus(row.status)) {
      return stateErrorContent(
        "PROGRAM_TERMINAL",
        `Program "${row.name}" is ${row.status} and cannot be paused.`,
      );
    }
    if (row.status === "paused") {
      return stateResult(row, "paused", null, "no_op");
    }

    await updateProgramStatus(db, row.id, "paused");
    await updateProgramNextRun(db, row.id, null);
    return stateResult(row, "paused", null, "applied");
  },
};

export const programResumeTool: Tool<ProgramStateInput, ProgramStateOutput> = {
  name: "program_resume",
  description:
    "Resume a paused program, recomputing its next run from now (no back-fill of missed runs). Use for " +
    "'turn my digest back on'. A terminal (completed/cancelled/failed) program cannot be resumed.",
  input_schema: {
    type: "object",
    properties: { id: { type: "string", description: "Program id (or unique short-id prefix)." } },
    required: ["id"],
  },
  category: "control",
  capability_tags: [],
  required_scopes: [],
  available_in: ["conversation"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return { name: this.name, description: this.description, input_schema: this.input_schema };
  },

  async handler(input, ctx): Promise<ToolResult<ProgramStateOutput>> {
    const resolved = requireOwnershipCtx(ctx);
    if (!resolved.ok) return resolved.error;
    const { db, principalId } = resolved.value;

    const lookup = await resolveProgram(db, input.id);
    if (lookup === null) return notFoundResult<ProgramStateOutput>(input.id);
    if (!lookup.ok) return lookup.error;
    const row = lookup.row;
    if (row.owner_principal_id !== principalId) return ownershipDeniedResult<ProgramStateOutput>();

    if (isTerminalStatus(row.status)) {
      return stateErrorContent(
        "PROGRAM_TERMINAL",
        `Program "${row.name}" is ${row.status} and cannot be resumed.`,
      );
    }
    if (row.status === "active") {
      return stateResult(row, "active", row.next_run_at, "no_op");
    }

    const nextRunAt = recomputeNextRun(row);
    await updateProgramStatus(db, row.id, "active");
    await updateProgramNextRun(db, row.id, nextRunAt);
    return stateResult(row, "active", nextRunAt, "applied");
  },
};

export const programCancelTool: Tool<ProgramStateInput, ProgramStateOutput> = {
  name: "program_cancel",
  description:
    "Cancel a program for good — a terminal action. It stops running and cannot be resumed (the row is " +
    "kept for history). Use when the operator wants to permanently stop a program. To merely pause it, " +
    "use program_pause instead.",
  input_schema: {
    type: "object",
    properties: { id: { type: "string", description: "Program id (or unique short-id prefix)." } },
    required: ["id"],
  },
  category: "control",
  capability_tags: [],
  required_scopes: [],
  available_in: ["conversation"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return { name: this.name, description: this.description, input_schema: this.input_schema };
  },

  async handler(input, ctx): Promise<ToolResult<ProgramStateOutput>> {
    const resolved = requireOwnershipCtx(ctx);
    if (!resolved.ok) return resolved.error;
    const { db, principalId } = resolved.value;

    const lookup = await resolveProgram(db, input.id);
    if (lookup === null) return notFoundResult<ProgramStateOutput>(input.id);
    if (!lookup.ok) return lookup.error;
    const row = lookup.row;
    if (row.owner_principal_id !== principalId) return ownershipDeniedResult<ProgramStateOutput>();

    if (isTerminalStatus(row.status)) {
      return stateResult(row, row.status, null, "no_op");
    }

    await updateProgramStatus(db, row.id, "cancelled");
    await updateProgramNextRun(db, row.id, null);
    return stateResult(row, "cancelled", null, "applied");
  },
};

// ── program_update ───────────────────────────────────────────────

export interface ProgramUpdateOutput {
  id: string;
  name: string;
  timing: string;
  status: string;
  /** Names of the fields that changed (includes "timing" when the schedule was replaced). */
  updated_fields: string[];
  /** The next run after the change. */
  next_run_at: string | null;
  next_run_local: string | null;
  next_run_relative: string | null;
  /** Local time of this call: what `*_relative` is relative to. */
  as_of: string;
}

function updateErrorContent(code: string, message: string): ToolResult<ProgramUpdateOutput> {
  return {
    success: false,
    content: {
      id: "",
      name: "",
      timing: "",
      status: "",
      updated_fields: [],
      next_run_at: null,
      next_run_local: null,
      next_run_relative: null,
      as_of: "",
    },
    error: { code, message },
  };
}

export const programUpdateTool: Tool<ProgramUpdateInput, ProgramUpdateOutput> = {
  name: "program_update",
  description:
    "Modify an existing program in place — its prompt, name, description, model, timing, allowed tools, " +
    "delivery mode, conversation mode, skip rule, workspace, or per-run timeout. Only the fields you pass change; the rest are kept. " +
    "Edit in place rather than cancelling and recreating (recreating orphans the run history). To retime, " +
    "pass EXACTLY ONE of `schedule` (wall-clock cron SCHEDULE — pair with `timezone`), `cadence_seconds` " +
    "(finish-to-start CADENCE), `run_at` (one-shot), or `daydream: true` (run when idle): this replaces " +
    "the timing and recomputes the next run from now (no back-fill). Use the program id (or unique prefix) from program_list. The calling " +
    "principal can only update their own programs; a terminal (completed/cancelled/failed) program cannot be updated.",
  input_schema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Program id (or unique short-id prefix) to update." },
      name: { type: "string", description: "New human-readable name." },
      prompt: {
        type: "string",
        description: `New prompt, replacing the existing one entirely. Max ${PROMPT_BYTE_CAP} bytes; don't embed secrets.`,
      },
      schedule: {
        type: "string",
        description:
          "Retime to a wall-clock SCHEDULE (5-field crontab). Mutually exclusive with cadence_seconds / run_at / daydream. Pair with timezone. Floor: once per minute.",
      },
      cadence_seconds: {
        type: "integer",
        description: `Retime to a finish-to-start CADENCE (seconds, floor ${MIN_CADENCE_SECONDS}). Mutually exclusive with schedule / run_at / daydream.`,
      },
      run_at: {
        type: "string",
        description:
          "Retime to a one-shot ISO-8601 instant. Mutually exclusive with schedule / cadence_seconds / daydream.",
      },
      daydream: {
        type: "boolean",
        description: `Retime to the daydream schedule (pass true). ${DAYDREAM_DESCRIPTION}`,
      },
      shape: {
        type: "string",
        enum: ["recurring", "queue_drain", "once"],
        description: "New run shape.",
      },
      description: {
        type: "string",
        description: "New description, shown by program_show. Pass an empty string to clear it.",
      },
      model_alias: { type: "string", description: "New model alias each run uses." },
      timezone: {
        type: "string",
        description: "New IANA timezone — only takes effect when `schedule` is also supplied.",
      },
      allowed_tools: {
        type: "array",
        items: { type: "string" },
        description: "New tool restriction, replacing any existing list.",
      },
      delivery_mode: {
        type: "string",
        enum: ["auto", "silent"],
        description:
          "New delivery mode (auto: the reply is the deliverable; silent: tool side effects are). Neither pushes the reply anywhere yet.",
      },
      conversation_mode: {
        type: "string",
        enum: [...PROGRAM_CONVERSATION_MODES],
        description: `New conversation mode. ${CONVERSATION_MODE_DESCRIPTION}`,
      },
      skip_when_no_notes: {
        type: "boolean",
        description: `New skip rule. ${SKIP_WHEN_NO_NOTES_DESCRIPTION}`,
      },
      max_iteration_seconds: {
        type: "integer",
        description: "New per-run wall-clock timeout in seconds.",
      },
      max_tool_rounds: {
        type: "integer",
        description:
          `New per-run tool-loop round cap (default ${PROGRAM_ITERATION_MAX_TOOL_ROUNDS}, max ` +
          `${PROGRAM_MAX_TOOL_ROUNDS_CEILING}). Pass 0 to clear the override back to the default. ` +
          `Raise this for a program that keeps hitting the cap and getting auto-blocked.`,
      },
      workspace_path: {
        type: "string",
        description: "New workspace directory path. Pass an empty string to clear it.",
      },
    },
    required: ["id"],
  },
  category: "control",
  capability_tags: [],
  required_scopes: [],
  available_in: ["conversation"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return { name: this.name, description: this.description, input_schema: this.input_schema };
  },

  async handler(input, ctx): Promise<ToolResult<ProgramUpdateOutput>> {
    const resolved = requireOwnershipCtx(ctx);
    if (!resolved.ok) return resolved.error;
    const { db, principalId } = resolved.value;

    if (!hasAnyUpdateField(input)) {
      const empty = noUpdateFieldsError();
      return updateErrorContent(
        empty.code,
        `${empty.message} To pause / resume / cancel, use program_pause / program_resume / program_cancel.`,
      );
    }

    const lookup = await resolveProgram(db, input.id);
    if (lookup === null) return notFoundResult<ProgramUpdateOutput>(input.id);
    if (!lookup.ok) return lookup.error;
    const row = lookup.row;
    if (row.owner_principal_id !== principalId) return ownershipDeniedResult<ProgramUpdateOutput>();

    const built = buildProgramUpdate(row, input);
    if (!built.ok) return updateErrorContent(built.error.code, built.error.message);
    const update = built.value;

    await updateProgram(db, row.id, update.patch);

    const nextRunAt =
      update.patch.nextRunAt === undefined ? row.next_run_at : update.patch.nextRunAt;
    const now = new Date();
    return {
      success: true,
      content: {
        id: row.id,
        name: update.name,
        timing: update.timingSummary,
        status: row.status,
        updated_fields: update.changed,
        next_run_at: nextRunAt,
        next_run_local: localOrNull(nextRunAt),
        next_run_relative: describeNextRun(nextRunAt, row.running_since, now),
        as_of: asOf(now),
      },
    };
  },
};

// ── Collected export ──────────────────────────────────────────────

export const PROGRAM_MANAGEMENT_TOOLS = [
  programCreateTool,
  programListTool,
  programShowTool,
  programUpdateTool,
  programPauseTool,
  programResumeTool,
  programCancelTool,
] as const;
