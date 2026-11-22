/**
 * Memory change events (M56): the store behind the `memory_changes` table.
 *
 * A change event is something that stopped being true, with the search terms
 * that find the memory it made stale. The dream records events as `pending`;
 * the change sweep (`change-sweep.ts`) works through them and marks each one
 * `applied`, `skipped` or `failed`.
 */

import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { MEMORY_CHANGES_DEFAULTS } from "../constants.js";

export const MEMORY_CHANGES_TABLE = "memory_changes";

export const MEMORY_CHANGE_STATUS = {
  pending: "pending",
  applied: "applied",
  skipped: "skipped",
  failed: "failed",
} as const;
export type MemoryChangeStatus = (typeof MEMORY_CHANGE_STATUS)[keyof typeof MEMORY_CHANGE_STATUS];

export const MEMORY_CHANGE_SOURCE = {
  dream: "dream",
  scan: "scan",
} as const;
export type MemoryChangeSource = (typeof MEMORY_CHANGE_SOURCE)[keyof typeof MEMORY_CHANGE_SOURCE];

/** An event as parsed from a model's `## Changes` lines, before it's stored. */
export interface MemoryChangeInput {
  /** YYYY-MM-DD, the local date of the change. */
  changedOn: string;
  summary: string;
  terms: string[];
}

/** What a sweep did with an event, stored as JSON in `result`. */
export interface MemoryChangeResult {
  /** Memory files edited, relative to the memory or address-book root. */
  edited?: string[];
  /** Operator-owned files that mention the change and need the operator. */
  flagged?: string[];
  /** Why the event was skipped or failed. */
  reason?: string;
}

export interface MemoryChange extends MemoryChangeInput {
  id: string;
  source: MemoryChangeSource;
  status: MemoryChangeStatus;
  attempts: number;
  result: MemoryChangeResult | null;
  /** ISO-8601. */
  createdAt: string;
  /** ISO-8601, set when the event is applied. */
  appliedAt: string | null;
}

interface MemoryChangeRow {
  id: string;
  summary: string;
  changed_on: string;
  terms: string;
  source: string;
  status: string;
  attempts: number;
  result: string | null;
  created_at: string;
  applied_at: string | null;
}

function parseRow(row: MemoryChangeRow): MemoryChange {
  return {
    id: row.id,
    summary: row.summary,
    changedOn: row.changed_on,
    terms: JSON.parse(row.terms) as string[],
    source: row.source as MemoryChangeSource,
    status: row.status as MemoryChangeStatus,
    attempts: Number(row.attempts),
    result: row.result ? (JSON.parse(row.result) as MemoryChangeResult) : null,
    createdAt: row.created_at,
    appliedAt: row.applied_at,
  };
}

/**
 * Tidy a model's search terms: trimmed, unique (ignoring case), long enough to
 * be distinctive, and capped. Order is kept, so the model's best terms survive
 * the cap.
 */
export function normaliseTerms(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of terms) {
    const term = raw.trim().replace(/^[`"']+|[`"']+$/g, "");
    const key = term.toLowerCase();
    const isTooShort = term.length < MEMORY_CHANGES_DEFAULTS.MIN_TERM_LENGTH;
    if (isTooShort || seen.has(key)) continue;
    seen.add(key);
    kept.push(term);
    if (kept.length >= MEMORY_CHANGES_DEFAULTS.MAX_TERMS) break;
  }
  return kept;
}

/**
 * Record events as `pending`. An event with the same date and summary (ignoring
 * case) as one already stored is skipped, so a re-run dream or scan doesn't
 * queue it twice. Returns the events actually recorded.
 */
export async function recordMemoryChanges(
  db: Knex,
  inputs: readonly MemoryChangeInput[],
  source: MemoryChangeSource,
  nowIso: string = new Date().toISOString(),
): Promise<MemoryChange[]> {
  const recorded: MemoryChange[] = [];
  for (const input of inputs) {
    const terms = normaliseTerms(input.terms);
    if (terms.length === 0) continue;

    const existing = (await db(MEMORY_CHANGES_TABLE)
      .where("changed_on", input.changedOn)
      .whereRaw("lower(summary) = ?", [input.summary.toLowerCase()])
      .first("id")) as { id: string } | undefined;
    if (existing) continue;

    const row: MemoryChangeRow = {
      id: randomUUID(),
      summary: input.summary,
      changed_on: input.changedOn,
      terms: JSON.stringify(terms),
      source,
      status: MEMORY_CHANGE_STATUS.pending,
      attempts: 0,
      result: null,
      created_at: nowIso,
      applied_at: null,
    };
    await db(MEMORY_CHANGES_TABLE).insert(row);
    recorded.push(parseRow(row));
  }
  return recorded;
}

/** Events still waiting for a sweep, oldest first. */
export async function listPendingMemoryChanges(db: Knex): Promise<MemoryChange[]> {
  const rows = (await db(MEMORY_CHANGES_TABLE)
    .where("status", MEMORY_CHANGE_STATUS.pending)
    .orderBy([
      { column: "changed_on", order: "asc" },
      { column: "created_at", order: "asc" },
    ])
    .select("*")) as MemoryChangeRow[];
  return rows.map(parseRow);
}

/** Every event, newest change first. `limit` caps the list. */
export async function listMemoryChanges(db: Knex, limit: number): Promise<MemoryChange[]> {
  const rows = (await db(MEMORY_CHANGES_TABLE)
    .orderBy([
      { column: "changed_on", order: "desc" },
      { column: "created_at", order: "desc" },
    ])
    .limit(limit)
    .select("*")) as MemoryChangeRow[];
  return rows.map(parseRow);
}

/**
 * Events recorded on or after `sinceIso`, whatever their status, oldest change
 * first. The dream and `scan` see these so they don't record a change twice.
 */
export async function listRecentMemoryChanges(db: Knex, sinceIso: string): Promise<MemoryChange[]> {
  const rows = (await db(MEMORY_CHANGES_TABLE)
    .where("created_at", ">=", sinceIso)
    .orderBy([
      { column: "changed_on", order: "asc" },
      { column: "created_at", order: "asc" },
    ])
    .select("*")) as MemoryChangeRow[];
  return rows.map(parseRow);
}

/** Mark an event applied, with what the sweep edited and flagged. */
export async function markMemoryChangeApplied(
  db: Knex,
  id: string,
  result: MemoryChangeResult,
  nowIso: string = new Date().toISOString(),
): Promise<void> {
  await db(MEMORY_CHANGES_TABLE)
    .where("id", id)
    .update({
      status: MEMORY_CHANGE_STATUS.applied,
      attempts: db.raw("attempts + 1"),
      result: JSON.stringify(result),
      applied_at: nowIso,
    });
}

/** Mark an event skipped: the sweep won't try it again. */
export async function markMemoryChangeSkipped(db: Knex, id: string, reason: string): Promise<void> {
  await db(MEMORY_CHANGES_TABLE)
    .where("id", id)
    .update({
      status: MEMORY_CHANGE_STATUS.skipped,
      result: JSON.stringify({ reason } satisfies MemoryChangeResult),
    });
}

/**
 * Count a failed attempt. The event stays `pending` for the next sweep until it
 * has used `MAX_ATTEMPTS`, then it's `failed`. Returns the new status.
 */
export async function recordMemoryChangeFailure(
  db: Knex,
  change: MemoryChange,
  result: MemoryChangeResult,
): Promise<MemoryChangeStatus> {
  const attempts = change.attempts + 1;
  const hasAttemptsLeft = attempts < MEMORY_CHANGES_DEFAULTS.MAX_ATTEMPTS;
  const status = hasAttemptsLeft ? MEMORY_CHANGE_STATUS.pending : MEMORY_CHANGE_STATUS.failed;
  await db(MEMORY_CHANGES_TABLE)
    .where("id", change.id)
    .update({ status, attempts, result: JSON.stringify(result) });
  return status;
}
