/**
 * Program configuration input: the rules for creating and updating a program
 * (M46.4).
 *
 * Two surfaces create and edit programs: the chat-side `program_create` /
 * `program_update` tools, and the admin CLI's `program create` / `program
 * update`. Both call into this module, so a program made from a chat and one
 * made from the CLI obey the same rules: exactly one timing, the one-minute
 * floor, the prompt cap, monologue programs always silent, the tool-round
 * ceiling. Neither surface may drift from the other.
 *
 * Nothing here touches the database. Each builder turns a raw input into the
 * values to write, or an error code and message the caller reports in its own
 * shape (a ToolResult, or console output).
 *
 * TIMING TERMINOLOGY IS STRICT: a
 * SCHEDULE is a wall-clock crontab expression; a CADENCE is a finish-to-start
 * interval. A DAYDREAM has no clock at all.
 */

import {
  PROGRAM_CONVERSATION_MODES,
  PROGRAM_MAX_TOOL_ROUNDS_CEILING,
  PROGRAM_SHAPES,
  type CreateProgramInput,
  type ProgramConversationMode,
  type ProgramRow,
  type ProgramSchedule,
  type ProgramShape,
} from "./types.js";
import { parseProgramRow, type ProgramConfigPatch } from "./queries.js";
import {
  computeNextFireTime,
  computeNextFireTimes,
  validateScheduleExpression,
} from "./cron-expression.js";
import { isTerminalStatus } from "./operations.js";

// ── Constants ─────────────────────────────────────────────────────

/** Default model alias for a new program. */
export const DEFAULT_MODEL_ALIAS = "fast";
/** Default per-iteration wall-clock timeout. */
export const DEFAULT_MAX_ITERATION_SECONDS = 600;
/** Hard fallback when the host's timezone cannot be resolved. */
const FALLBACK_TIMEZONE = "UTC";
/** Iterations closer together than this are rejected (both clocks). Floor of 1 minute. */
export const MIN_CADENCE_SECONDS = 60;
/** Hard cap on prompt length. Generous but not unbounded. */
export const PROMPT_BYTE_CAP = 4096;
/** Valid delivery modes. */
export const VALID_DELIVERY_MODES = ["auto", "silent"] as const;
export type ProgramDeliveryMode = (typeof VALID_DELIVERY_MODES)[number];
const DEFAULT_DELIVERY_MODE: ProgramDeliveryMode = "auto";

// ── Inputs ────────────────────────────────────────────────────────

export interface ProgramCreateInput {
  name: string;
  prompt: string;
  schedule?: string;
  cadence_seconds?: number;
  run_at?: string;
  daydream?: boolean;
  shape?: ProgramShape;
  description?: string;
  model_alias?: string;
  timezone?: string;
  allowed_tools?: string[];
  delivery_mode?: ProgramDeliveryMode;
  conversation_mode?: ProgramConversationMode;
  skip_when_no_notes?: boolean;
  max_iteration_seconds?: number;
  max_tool_rounds?: number;
  workspace_path?: string;
}

export interface ProgramUpdateInput {
  id: string;
  name?: string;
  prompt?: string;
  schedule?: string;
  cadence_seconds?: number;
  run_at?: string;
  daydream?: boolean;
  shape?: ProgramShape;
  description?: string;
  model_alias?: string;
  timezone?: string;
  allowed_tools?: string[];
  delivery_mode?: ProgramDeliveryMode;
  conversation_mode?: ProgramConversationMode;
  /** New skip rule: an explicit choice that survives a change of conversation mode. */
  skip_when_no_notes?: boolean;
  max_iteration_seconds?: number;
  /** New per-run tool-loop round cap. Pass 0 or null to clear back to the default. */
  max_tool_rounds?: number | null;
  workspace_path?: string;
}

/** Fields an update can change. `timezone` is a modifier of `schedule`, not standalone. */
export const PROGRAM_UPDATABLE_FIELDS = [
  "name",
  "prompt",
  "schedule",
  "cadence_seconds",
  "run_at",
  "daydream",
  "shape",
  "description",
  "model_alias",
  "allowed_tools",
  "delivery_mode",
  "conversation_mode",
  "skip_when_no_notes",
  "max_iteration_seconds",
  "max_tool_rounds",
  "workspace_path",
] as const;

// ── Results ───────────────────────────────────────────────────────

export interface ProgramInputError {
  code: string;
  message: string;
}

export type ProgramInputResult<T> =
  { ok: true; value: T } | { ok: false; error: ProgramInputError };

function inputError<T>(code: string, message: string): ProgramInputResult<T> {
  return { ok: false, error: { code, message } };
}

/** Everything a new program needs except who owns it and where it came from. */
export type ProgramCreateFields = Omit<
  CreateProgramInput,
  "ownerPrincipalId" | "parentConversationId" | "parentTurnId"
>;

export interface BuiltProgramCreate {
  fields: ProgramCreateFields;
  name: string;
  shape: ProgramShape;
  timingSummary: string;
  /** Null for a daydream program: the daydream timer picks it, nothing is scheduled. */
  nextRunAt: string | null;
}

export interface BuiltProgramUpdate {
  patch: ProgramConfigPatch;
  /** Names of the fields that changed (includes "timing" when the schedule was replaced). */
  changed: string[];
  name: string;
  timingSummary: string;
}

// ── Shared helpers ────────────────────────────────────────────────

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Validate + clamp a caller-supplied `max_tool_rounds`. A positive whole number
 * is required (a per-iteration tool-loop cap of zero is meaningless); anything
 * above the ceiling clamps down rather than erroring, so a well-meaning "give it
 * plenty of headroom" doesn't hand a program an unbounded budget.
 */
function validateMaxToolRounds(
  value: number,
): { ok: true; value: number } | { ok: false; message: string } {
  if (!Number.isInteger(value) || value < 1) {
    return { ok: false, message: "max_tool_rounds must be a positive whole number." };
  }
  return { ok: true, value: Math.min(value, PROGRAM_MAX_TOOL_ROUNDS_CEILING) };
}

/**
 * Check a requested conversation mode against the delivery mode (M50). A
 * monologue program is always silent: its output must never land in a chat,
 * so an explicit `auto` is refused and an absent delivery mode becomes
 * `silent`.
 */
function resolveConversationMode(
  requestedMode: unknown,
  requestedDelivery: ProgramDeliveryMode | undefined,
):
  | { ok: true; mode: ProgramConversationMode | undefined; forceSilent: boolean }
  | { ok: false; error: ProgramInputError } {
  if (requestedMode === undefined) return { ok: true, mode: undefined, forceSilent: false };
  if (!(PROGRAM_CONVERSATION_MODES as readonly unknown[]).includes(requestedMode)) {
    return {
      ok: false,
      error: {
        code: "INVALID_CONVERSATION_MODE",
        message: `conversation_mode must be one of: ${PROGRAM_CONVERSATION_MODES.join(", ")}. Got: ${String(requestedMode)}`,
      },
    };
  }
  const mode = requestedMode as ProgramConversationMode;
  const isMonologue = mode === "monologue";
  if (isMonologue && requestedDelivery === "auto") {
    return {
      ok: false,
      error: {
        code: "MONOLOGUE_MUST_BE_SILENT",
        message: "A monologue program is always silent; drop delivery_mode or set it to 'silent'.",
      },
    };
  }
  return { ok: true, mode, forceSilent: isMonologue };
}

/**
 * Resolve the default IANA timezone for schedule interpretation. Host TZ (via
 * Intl, which respects `$TZ`) → UTC. Resolved at call time so `$TZ` overrides
 * are honoured without restarting.
 */
function defaultTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.trim().length > 0) return tz;
  } catch {
    // Intl unavailable — fall through to the hard fallback.
  }
  return FALLBACK_TIMEZONE;
}

/** One-line timing summary, terminology-strict (schedule vs cadence). */
export function programTimingSummary(s: ProgramSchedule): string {
  switch (s.kind) {
    case "cron":
      return s.cronExpression;
    case "interval":
      return `${s.intervalSeconds}s cadence`;
    case "once":
      return `once @ ${s.runAt}`;
    case "daydream":
      return "daydream";
  }
}

function checkPrompt(prompt: string, tooLargeMessage: string): ProgramInputError | null {
  if (prompt.trim().length === 0) {
    return { code: "EMPTY_PROMPT", message: "Program prompt cannot be empty." };
  }
  const promptBytes = Buffer.byteLength(prompt, "utf8");
  if (promptBytes > PROMPT_BYTE_CAP) {
    return {
      code: "PROMPT_TOO_LARGE",
      message: `${tooLargeMessage} (This one is ${promptBytes} bytes.)`,
    };
  }
  return null;
}

function checkShape(shape: unknown): ProgramInputError | null {
  if (PROGRAM_SHAPES.includes(shape as ProgramShape)) return null;
  return {
    code: "INVALID_SHAPE",
    message: `shape must be one of: ${PROGRAM_SHAPES.join(", ")}. Got: ${String(shape)}`,
  };
}

function checkDeliveryMode(mode: unknown): ProgramInputError | null {
  if (VALID_DELIVERY_MODES.includes(mode as ProgramDeliveryMode)) return null;
  return {
    code: "INVALID_DELIVERY_MODE",
    message: `delivery_mode must be one of: ${VALID_DELIVERY_MODES.join(", ")}. Got: ${String(mode)}`,
  };
}

// ── Timing ────────────────────────────────────────────────────────

/** Just the timing-bearing inputs — shared by create and update. */
interface TimingInput {
  schedule?: string;
  cadence_seconds?: number;
  run_at?: string;
  daydream?: boolean;
  timezone?: string;
}

interface ResolvedTiming {
  schedule: ProgramSchedule;
  nextRunAt: string | null;
  defaultShape: ProgramShape;
}

/** How many timing inputs a create/update call supplied. `daydream: false` doesn't count. */
function countTimingInputs(input: TimingInput): number {
  const hasSchedule = typeof input.schedule === "string" && input.schedule.trim().length > 0;
  const hasCadence = typeof input.cadence_seconds === "number";
  const hasRunAt = typeof input.run_at === "string" && input.run_at.trim().length > 0;
  const hasDaydream = input.daydream === true;
  return [hasSchedule, hasCadence, hasRunAt, hasDaydream].filter(Boolean).length;
}

/** Resolve which of the four timing inputs was supplied (exactly one required). */
function resolveTiming(input: TimingInput): ProgramInputResult<ResolvedTiming> {
  const hasSchedule = typeof input.schedule === "string" && input.schedule.trim().length > 0;
  const hasCadence = typeof input.cadence_seconds === "number";
  const count = countTimingInputs(input);

  if (count !== 1) {
    return inputError(
      "INVALID_TIMING",
      "Provide exactly one timing input: `schedule` (a crontab expression — a wall-clock SCHEDULE), " +
        "`cadence_seconds` (a finish-to-start CADENCE), `run_at` (a one-shot ISO-8601 instant), " +
        `or \`daydream: true\` (run when you're idle). Got ${count}.`,
    );
  }

  if (input.daydream === true) {
    // No clock: the daydream timer picks the program when the agent is idle.
    return {
      ok: true,
      value: { schedule: { kind: "daydream" }, nextRunAt: null, defaultShape: "recurring" },
    };
  }

  if (hasSchedule) {
    const expr = (input.schedule as string).trim();
    const timezone =
      input.timezone && input.timezone.trim().length > 0
        ? input.timezone.trim()
        : defaultTimezone();
    const invalid = validateScheduleExpression(expr);
    if (invalid) {
      return inputError("INVALID_SCHEDULE", `Invalid cron schedule "${expr}": ${invalid}`);
    }
    // Once-per-minute floor: compute the next two fires and require a >= 60s gap.
    let times;
    try {
      times = computeNextFireTimes(expr, timezone, 2);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return inputError(
        "INVALID_SCHEDULE",
        `Could not evaluate schedule "${expr}" in "${timezone}": ${msg}`,
      );
    }
    if (times.length < 2) {
      return inputError(
        "ONE_SHOT_SCHEDULE",
        `Schedule "${expr}" fires only once. Use \`run_at\` for a one-shot; \`schedule\` is for recurring wall-clock work.`,
      );
    }
    const gapMs = times[1].nextFireDate.getTime() - times[0].nextFireDate.getTime();
    if (gapMs < MIN_CADENCE_SECONDS * 1000) {
      return inputError(
        "SCHEDULE_TOO_FAST",
        `Schedule "${expr}" fires more often than once per minute (floor ${MIN_CADENCE_SECONDS}s). ` +
          `Pick a slower schedule (e.g. "*/5 * * * *").`,
      );
    }
    return {
      ok: true,
      value: {
        schedule: { kind: "cron", cronExpression: expr, timezone },
        nextRunAt: computeNextFireTime(expr, timezone).nextFireAt,
        defaultShape: "recurring",
      },
    };
  }

  if (hasCadence) {
    const secs = input.cadence_seconds as number;
    if (!Number.isInteger(secs) || secs < MIN_CADENCE_SECONDS) {
      return inputError(
        "CADENCE_TOO_FAST",
        `cadence_seconds must be a whole number of seconds >= ${MIN_CADENCE_SECONDS} (the finish-to-start floor). Got ${String(secs)}.`,
      );
    }
    // Interval programs fire promptly, then wait `secs` after each run finishes.
    return {
      ok: true,
      value: {
        schedule: { kind: "interval", intervalSeconds: secs },
        nextRunAt: nowIso(),
        defaultShape: "recurring",
      },
    };
  }

  // hasRunAt
  const at = (input.run_at as string).trim();
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) {
    return inputError("INVALID_RUN_AT", `run_at "${at}" is not a valid ISO-8601 timestamp.`);
  }
  const iso = when.toISOString();
  return {
    ok: true,
    value: { schedule: { kind: "once", runAt: iso }, nextRunAt: iso, defaultShape: "once" },
  };
}

// ── Create ────────────────────────────────────────────────────────

/**
 * Validate a create input and resolve its defaults. The caller adds the owner
 * (and, from a chat, the parent conversation) and writes it with
 * `createProgram`.
 */
export function buildProgramCreate(
  input: ProgramCreateInput,
): ProgramInputResult<BuiltProgramCreate> {
  const name = input.name.trim();
  if (name.length === 0) return inputError("EMPTY_NAME", "Program name cannot be empty.");

  const promptError = checkPrompt(
    input.prompt,
    `Program prompt exceeds ${PROMPT_BYTE_CAP}-byte cap. Trim it down — every run carries this text into the model's context.`,
  );
  if (promptError) return { ok: false, error: promptError };

  if (input.shape !== undefined) {
    const shapeError = checkShape(input.shape);
    if (shapeError) return { ok: false, error: shapeError };
  }

  let deliveryMode: ProgramDeliveryMode = DEFAULT_DELIVERY_MODE;
  if (input.delivery_mode !== undefined) {
    const deliveryError = checkDeliveryMode(input.delivery_mode);
    if (deliveryError) return { ok: false, error: deliveryError };
    deliveryMode = input.delivery_mode;
  }

  const conversation = resolveConversationMode(input.conversation_mode, input.delivery_mode);
  if (!conversation.ok) return { ok: false, error: conversation.error };
  if (conversation.forceSilent) deliveryMode = "silent";

  let maxToolRounds: number | null = null;
  if (input.max_tool_rounds !== undefined) {
    const checked = validateMaxToolRounds(input.max_tool_rounds);
    if (!checked.ok) return inputError("INVALID_MAX_TOOL_ROUNDS", checked.message);
    maxToolRounds = checked.value;
  }

  const timing = resolveTiming(input);
  if (!timing.ok) return timing;

  const shape: ProgramShape = input.shape ?? timing.value.defaultShape;
  const modelAlias =
    input.model_alias && input.model_alias.trim().length > 0
      ? input.model_alias.trim()
      : DEFAULT_MODEL_ALIAS;

  return {
    ok: true,
    value: {
      fields: {
        name,
        prompt: input.prompt,
        schedule: timing.value.schedule,
        modelAlias,
        shape,
        description: input.description ?? null,
        allowedTools: input.allowed_tools,
        maxIterationSeconds: input.max_iteration_seconds ?? DEFAULT_MAX_ITERATION_SECONDS,
        maxToolRounds,
        workspacePath: input.workspace_path ?? null,
        deliveryMode,
        conversationMode: conversation.mode,
        skipWhenNoNotes: input.skip_when_no_notes ?? null,
        status: "active",
        nextRunAt: timing.value.nextRunAt,
      },
      name,
      shape,
      timingSummary: programTimingSummary(timing.value.schedule),
      nextRunAt: timing.value.nextRunAt,
    },
  };
}

// ── Update ────────────────────────────────────────────────────────

/** Whether an update input carries at least one field to change. */
export function hasAnyUpdateField(input: Partial<ProgramUpdateInput>): boolean {
  return PROGRAM_UPDATABLE_FIELDS.some((f) => input[f] !== undefined);
}

/** The error for an update that changes nothing. */
export function noUpdateFieldsError(): ProgramInputError {
  return {
    code: "NO_UPDATE_FIELDS",
    message: `Pass at least one field to change: ${PROGRAM_UPDATABLE_FIELDS.join(", ")}.`,
  };
}

/**
 * Validate an update against an existing program and build the patch to
 * write with `updateProgram`. Ownership is the caller's concern; a terminal
 * program is refused here, for every surface.
 */
export function buildProgramUpdate(
  row: ProgramRow,
  input: Omit<ProgramUpdateInput, "id">,
): ProgramInputResult<BuiltProgramUpdate> {
  if (isTerminalStatus(row.status)) {
    return inputError(
      "PROGRAM_TERMINAL",
      `Program "${row.name}" is ${row.status} and cannot be updated.`,
    );
  }

  const patch: ProgramConfigPatch = {};
  const changed: string[] = [];

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (name.length === 0) return inputError("EMPTY_NAME", "Program name cannot be empty.");
    patch.name = name;
    changed.push("name");
  }
  if (input.prompt !== undefined) {
    const promptError = checkPrompt(
      input.prompt,
      `Program prompt exceeds ${PROMPT_BYTE_CAP}-byte cap. Trim it down.`,
    );
    if (promptError) return { ok: false, error: promptError };
    patch.prompt = input.prompt;
    changed.push("prompt");
  }
  if (input.description !== undefined) {
    patch.description = input.description.trim().length === 0 ? null : input.description;
    changed.push("description");
  }
  if (input.model_alias !== undefined) {
    const alias = input.model_alias.trim();
    if (alias.length === 0) return inputError("EMPTY_MODEL_ALIAS", "model_alias cannot be empty.");
    patch.modelAlias = alias;
    changed.push("model_alias");
  }
  if (input.allowed_tools !== undefined) {
    patch.allowedTools = input.allowed_tools;
    changed.push("allowed_tools");
  }
  if (input.delivery_mode !== undefined) {
    const deliveryError = checkDeliveryMode(input.delivery_mode);
    if (deliveryError) return { ok: false, error: deliveryError };
    patch.deliveryMode = input.delivery_mode;
    changed.push("delivery_mode");
  }
  // A program that is, or is becoming, a monologue program stays silent.
  const effectiveMode = input.conversation_mode ?? row.conversation_mode;
  const conversation = resolveConversationMode(effectiveMode, input.delivery_mode);
  if (!conversation.ok) return { ok: false, error: conversation.error };
  if (input.conversation_mode !== undefined) {
    patch.conversationMode = conversation.mode;
    changed.push("conversation_mode");
  }
  if (conversation.forceSilent && row.delivery_mode !== "silent") {
    patch.deliveryMode = "silent";
    if (!changed.includes("delivery_mode")) changed.push("delivery_mode");
  }
  if (input.skip_when_no_notes !== undefined) {
    patch.skipWhenNoNotes = input.skip_when_no_notes;
    changed.push("skip_when_no_notes");
  }
  if (input.max_iteration_seconds !== undefined) {
    const isPositiveWhole =
      Number.isInteger(input.max_iteration_seconds) && input.max_iteration_seconds >= 1;
    if (!isPositiveWhole) {
      return inputError(
        "INVALID_MAX_ITERATION",
        "max_iteration_seconds must be a positive whole number of seconds.",
      );
    }
    patch.maxIterationSeconds = input.max_iteration_seconds;
    changed.push("max_iteration_seconds");
  }
  if (input.max_tool_rounds !== undefined) {
    // 0 or null clears the override back to the program default; a positive
    // value is validated + clamped to the ceiling.
    if (input.max_tool_rounds === null || input.max_tool_rounds === 0) {
      patch.maxToolRounds = null;
    } else {
      const checked = validateMaxToolRounds(input.max_tool_rounds);
      if (!checked.ok) return inputError("INVALID_MAX_TOOL_ROUNDS", checked.message);
      patch.maxToolRounds = checked.value;
    }
    changed.push("max_tool_rounds");
  }
  if (input.workspace_path !== undefined) {
    patch.workspacePath = input.workspace_path.trim().length === 0 ? null : input.workspace_path;
    changed.push("workspace_path");
  }
  if (input.shape !== undefined) {
    const shapeError = checkShape(input.shape);
    if (shapeError) return { ok: false, error: shapeError };
    patch.shape = input.shape;
    changed.push("shape");
  }

  // Timing: at most one of schedule / cadence_seconds / run_at / daydream.
  // Reuse resolveTiming (which enforces "exactly one" + the floors) only when
  // at least one is supplied — for an update, supplying none just leaves the
  // timing alone.
  if (countTimingInputs(input) > 0) {
    const timing = resolveTiming(input);
    if (!timing.ok) return timing;
    patch.schedule = timing.value.schedule;
    // Recompute the next run only for an active program; a paused/blocked one
    // stays unscheduled until a resume recomputes it.
    if (row.status === "active") patch.nextRunAt = timing.value.nextRunAt;
    changed.push("timing");
  }

  const effectiveSchedule = patch.schedule ?? parseProgramRow(row).schedule;
  return {
    ok: true,
    value: {
      patch,
      changed,
      name: patch.name ?? row.name,
      timingSummary: programTimingSummary(effectiveSchedule),
    },
  };
}
