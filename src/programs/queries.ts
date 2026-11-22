/**
 * Data-access layer for the unified `programs` model (M46.1).
 *
 * Functions take an injected `db: Knex` (house convention — no global
 * singleton). JSON columns are serialised on write / parsed on read here, at
 * the data boundary. Row types come back snake_case; `parseProgramRow` is the
 * one place that turns a row into the typed `Program` domain object.
 *
 * This layer is dormant until a later chunk wires it into the scheduler — it
 * touches nothing the live system runs today.
 */

import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import {
  PROGRAM_CONVERSATION_MODES,
  TERMINAL_PROGRAM_STATUSES,
  type CreateProgramInput,
  type DeliveryMode,
  type ProgramConversationMode,
  type Program,
  type ProgramListFilter,
  type ProgramRow,
  type ProgramRunRow,
  type ProgramSchedule,
  type ProgramShape,
  type ProgramStatus,
  type RecordRunInput,
} from "./types.js";

function nowIso(): string {
  return new Date().toISOString();
}

// ── Schedule ↔ columns ───────────────────────────────────────────────────

function scheduleToColumns(s: ProgramSchedule): {
  schedule_kind: string;
  interval_seconds: number | null;
  cron_expression: string | null;
  timezone: string | null;
  run_at: string | null;
} {
  return {
    schedule_kind: s.kind,
    interval_seconds: s.kind === "interval" ? s.intervalSeconds : null,
    cron_expression: s.kind === "cron" ? s.cronExpression : null,
    timezone: s.kind === "cron" ? s.timezone : null,
    run_at: s.kind === "once" ? s.runAt : null,
  };
}

/** Read a boolean column that SQLite hands back as 0/1 and Postgres as a boolean. */
function readBooleanColumn(value: boolean | number | null): boolean | null {
  if (value === null) return null;
  return value === true || value === 1;
}

function rowToSchedule(row: ProgramRow): ProgramSchedule {
  switch (row.schedule_kind) {
    case "interval":
      return { kind: "interval", intervalSeconds: row.interval_seconds ?? 0 };
    case "cron":
      return {
        kind: "cron",
        cronExpression: row.cron_expression ?? "",
        timezone: row.timezone ?? "",
      };
    case "once":
      return { kind: "once", runAt: row.run_at ?? "" };
    case "daydream":
      return { kind: "daydream" };
    default:
      throw new Error(`program ${row.id}: unknown schedule_kind "${row.schedule_kind}"`);
  }
}

// ── Create / read ────────────────────────────────────────────────────────

export async function createProgram(
  db: Knex,
  input: CreateProgramInput,
): Promise<{ id: string; createdAt: string }> {
  const id = randomUUID();
  const now = nowIso();
  await db("programs").insert({
    id,
    owner_principal_id: input.ownerPrincipalId,
    parent_conversation_id: input.parentConversationId ?? null,
    parent_turn_id: input.parentTurnId ?? null,
    name: input.name,
    description: input.description ?? null,
    prompt: input.prompt,
    shape: input.shape ?? "recurring",
    ...scheduleToColumns(input.schedule),
    model_alias: input.modelAlias,
    // null/undefined → null (use global default tools); an array → that list.
    allowed_tools: input.allowedTools == null ? null : JSON.stringify(input.allowedTools),
    max_iteration_seconds: input.maxIterationSeconds ?? 600,
    max_tool_rounds: input.maxToolRounds ?? null,
    workspace_path: input.workspacePath ?? null,
    delivery_mode: input.deliveryMode ?? "auto",
    conversation_mode: input.conversationMode ?? "ephemeral",
    skip_when_no_notes: input.skipWhenNoNotes ?? null,
    status: input.status ?? "active",
    running_since: null,
    next_run_at: input.nextRunAt ?? null,
    last_run_at: null,
    last_status: null,
    run_count: 0,
    vars: JSON.stringify(input.vars ?? {}),
    metadata: JSON.stringify(input.metadata ?? {}),
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  return { id, createdAt: now };
}

/** Mutable program configuration (program_update). Only provided keys change. */
export interface ProgramConfigPatch {
  name?: string;
  prompt?: string;
  description?: string | null;
  modelAlias?: string;
  allowedTools?: string[] | null;
  deliveryMode?: DeliveryMode;
  conversationMode?: ProgramConversationMode;
  /** Skip rule; `null` clears it back to the conversation-mode default. */
  skipWhenNoNotes?: boolean | null;
  maxIterationSeconds?: number;
  /** Per-program tool-loop round cap; `null` clears the override (→ default). */
  maxToolRounds?: number | null;
  workspacePath?: string | null;
  shape?: ProgramShape;
  /** Replace the schedule (may change kind); pass `nextRunAt` alongside. */
  schedule?: ProgramSchedule;
  nextRunAt?: string | null;
}

/**
 * Patch a program's configuration. Only fields present on `patch` are written
 * (an explicit `null` clears a nullable column; an absent key is left alone).
 * Always bumps `updated_at`.
 */
export async function updateProgram(
  db: Knex,
  id: string,
  patch: ProgramConfigPatch,
): Promise<void> {
  const updates: Record<string, unknown> = { updated_at: nowIso() };
  if (patch.name !== undefined) updates.name = patch.name;
  if (patch.prompt !== undefined) updates.prompt = patch.prompt;
  if (patch.description !== undefined) updates.description = patch.description;
  if (patch.modelAlias !== undefined) updates.model_alias = patch.modelAlias;
  if (patch.allowedTools !== undefined) {
    updates.allowed_tools = patch.allowedTools === null ? null : JSON.stringify(patch.allowedTools);
  }
  if (patch.deliveryMode !== undefined) updates.delivery_mode = patch.deliveryMode;
  if (patch.conversationMode !== undefined) updates.conversation_mode = patch.conversationMode;
  if (patch.skipWhenNoNotes !== undefined) updates.skip_when_no_notes = patch.skipWhenNoNotes;
  if (patch.maxIterationSeconds !== undefined) {
    updates.max_iteration_seconds = patch.maxIterationSeconds;
  }
  if (patch.maxToolRounds !== undefined) updates.max_tool_rounds = patch.maxToolRounds;
  if (patch.workspacePath !== undefined) updates.workspace_path = patch.workspacePath;
  if (patch.shape !== undefined) updates.shape = patch.shape;
  if (patch.schedule !== undefined) Object.assign(updates, scheduleToColumns(patch.schedule));
  if (patch.nextRunAt !== undefined) updates.next_run_at = patch.nextRunAt;
  await db("programs").where("id", id).update(updates);
}

export async function getProgram(db: Knex, id: string): Promise<ProgramRow | null> {
  const row = (await db("programs").where("id", id).first()) as ProgramRow | undefined;
  return row ?? null;
}

export async function listPrograms(
  db: Knex,
  filter: ProgramListFilter = {},
): Promise<ProgramRow[]> {
  const limit = Math.min(filter.limit ?? 50, 500);
  let query = db("programs").orderBy("created_at", "desc").limit(limit);
  if (filter.status && filter.status.length > 0) {
    query = query.whereIn("status", filter.status);
  }
  if (filter.shape && filter.shape.length > 0) {
    query = query.whereIn("shape", filter.shape);
  }
  if (filter.ownerPrincipalId) {
    query = query.where("owner_principal_id", filter.ownerPrincipalId);
  }
  return query as Promise<ProgramRow[]>;
}

/**
 * Programs the scheduler should run now: active, not already in-flight (the
 * single-iteration-concurrency invariant), and due. Ordered oldest-due-first.
 */
export async function queryDuePrograms(
  db: Knex,
  now: string,
  limit: number,
): Promise<ProgramRow[]> {
  return db("programs")
    .where("status", "active")
    .whereNull("running_since")
    .whereNotNull("next_run_at")
    .where("next_run_at", "<=", now)
    .orderBy("next_run_at", "asc")
    .limit(limit) as Promise<ProgramRow[]>;
}

// ── Lifecycle / scheduling updates ───────────────────────────────────────

export async function updateProgramStatus(
  db: Knex,
  id: string,
  status: ProgramStatus,
  opts: { completedAt?: string } = {},
): Promise<void> {
  const now = nowIso();
  const patch: Record<string, unknown> = { status, updated_at: now };
  if (TERMINAL_PROGRAM_STATUSES.includes(status)) {
    patch.completed_at = opts.completedAt ?? now;
  }
  await db("programs").where("id", id).update(patch);
}

export async function updateProgramNextRun(
  db: Knex,
  id: string,
  nextRunAt: string | null,
): Promise<void> {
  await db("programs").where("id", id).update({ next_run_at: nextRunAt, updated_at: nowIso() });
}

/** Set the single-iteration-concurrency lock (a run is starting). */
export async function markProgramRunning(
  db: Knex,
  id: string,
  since: string = nowIso(),
): Promise<void> {
  await db("programs").where("id", id).update({ running_since: since, updated_at: nowIso() });
}

/** Clear the lock (a run finished, crashed-and-reclaimed, etc.). */
export async function clearProgramRunning(db: Knex, id: string): Promise<void> {
  await db("programs").where("id", id).update({ running_since: null, updated_at: nowIso() });
}

/** Apply the inter-iteration directive's model change for the next run. */
export async function setProgramModel(db: Knex, id: string, modelAlias: string): Promise<void> {
  await db("programs").where("id", id).update({ model_alias: modelAlias, updated_at: nowIso() });
}

async function patchJsonColumn(
  db: Knex,
  id: string,
  column: "vars" | "metadata",
  patch: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const row = (await db("programs").where("id", id).first(column)) as
    Record<string, string> | undefined;
  const raw = row?.[column];
  const current = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  await db("programs")
    .where("id", id)
    .update({ [column]: JSON.stringify(patch(current)), updated_at: nowIso() });
}

/** Read-merge-write the control-plane scratch (`vars`). */
export function patchProgramVars(
  db: Knex,
  id: string,
  patch: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  return patchJsonColumn(db, id, "vars", patch);
}

/** Read-merge-write free-form `metadata`. */
export function patchProgramMetadata(
  db: Knex,
  id: string,
  patch: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  return patchJsonColumn(db, id, "metadata", patch);
}

// ── Run history (program_runs) ───────────────────────────────────────────

/** Next monotonic run sequence for a program (DB-authoritative). */
export async function nextRunSequence(db: Knex, programId: string): Promise<number> {
  const row = (await db("program_runs")
    .where("program_id", programId)
    .max("sequence as maxSeq")
    .first()) as { maxSeq: number | null } | undefined;
  return (row?.maxSeq ?? 0) + 1;
}

/**
 * Record a completed (or skipped) run and bump the program's run counters,
 * atomically. Returns the new run id.
 */
export async function recordRun(db: Knex, input: RecordRunInput): Promise<string> {
  const id = randomUUID();
  const now = nowIso();
  await db.transaction(async (trx) => {
    const seqRow = (await trx("program_runs")
      .where("program_id", input.programId)
      .max("sequence as maxSeq")
      .first()) as { maxSeq: number | null } | undefined;
    const sequence = (seqRow?.maxSeq ?? 0) + 1;

    await trx("program_runs").insert({
      id,
      program_id: input.programId,
      sequence,
      status: input.status,
      started_at: input.startedAt,
      ended_at: input.endedAt ?? null,
      model_alias: input.modelAlias ?? null,
      usage: input.usage != null ? JSON.stringify(input.usage) : null,
      error: input.error ?? null,
      conversation_id: input.conversationId ?? null,
      resulting_turn_id: input.resultingTurnId ?? null,
      delivered: input.delivered == null ? null : input.delivered ? 1 : 0,
      summary: input.summary ?? null,
      daydream: input.daydream ?? false,
      created_at: now,
    });

    await trx("programs")
      .where("id", input.programId)
      .update({
        last_run_at: input.endedAt ?? input.startedAt,
        last_status: input.status,
        updated_at: now,
      });
    await trx("programs").where("id", input.programId).increment("run_count", 1);
  });
  return id;
}

export async function getProgramRun(db: Knex, runId: string): Promise<ProgramRunRow | null> {
  const row = (await db("program_runs").where("id", runId).first()) as ProgramRunRow | undefined;
  return row ?? null;
}

/** A program's runs, newest-first (for "why did this fail?" introspection). */
export async function listProgramRuns(
  db: Knex,
  programId: string,
  opts: { limit?: number } = {},
): Promise<ProgramRunRow[]> {
  const limit = Math.min(opts.limit ?? 50, 500);
  return db("program_runs")
    .where("program_id", programId)
    .orderBy("sequence", "desc")
    .limit(limit) as Promise<ProgramRunRow[]>;
}

// ── Row → domain ─────────────────────────────────────────────────────────

function parseConversationMode(row: ProgramRow): ProgramConversationMode {
  const mode = row.conversation_mode;
  if (!(PROGRAM_CONVERSATION_MODES as readonly string[]).includes(mode)) {
    throw new Error(`program ${row.id}: unknown conversation_mode "${mode}"`);
  }
  return mode as ProgramConversationMode;
}

/** Parse a DB row into the typed `Program` domain object (JSON + schedule). */
export function parseProgramRow(row: ProgramRow): Program {
  return {
    id: row.id,
    ownerPrincipalId: row.owner_principal_id,
    parentConversationId: row.parent_conversation_id,
    parentTurnId: row.parent_turn_id,
    name: row.name,
    description: row.description,
    prompt: row.prompt,
    shape: row.shape as ProgramShape,
    schedule: rowToSchedule(row),
    modelAlias: row.model_alias,
    allowedTools: row.allowed_tools == null ? null : (JSON.parse(row.allowed_tools) as string[]),
    maxIterationSeconds: row.max_iteration_seconds,
    maxToolRounds: row.max_tool_rounds,
    workspacePath: row.workspace_path,
    deliveryMode: row.delivery_mode as DeliveryMode,
    conversationMode: parseConversationMode(row),
    skipWhenNoNotes: readBooleanColumn(row.skip_when_no_notes),
    status: row.status as ProgramStatus,
    runningSince: row.running_since,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    runCount: row.run_count,
    vars: JSON.parse(row.vars) as Record<string, unknown>,
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}
