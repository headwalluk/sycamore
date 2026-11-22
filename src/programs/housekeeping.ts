/**
 * Deterministic housekeeping sweeps for scheduled-work DB debris (M46.2).
 *
 * Unlike the memory tidies (bio / core / long-term rollup), these are pure DB
 * pruning — no LLM, no vault (the vault is markdown-only and categorically
 * refuses the database). They reap two kinds of accreted rows:
 *
 *   - `pruneEphemeralConversations` — the fresh conversation each program (and
 *     legacy silent cron) iteration creates, tagged `metadata.ephemeral = true`
 *     precisely so this sweep can find and remove it. A busy node accumulates
 *     one per firing forever otherwise (the observed pile-up on Zee).
 *   - `pruneFinalizedMonologues` — inner monologues (M50) the dream has closed.
 *     Each day's monologue is consolidated into memory when the dream
 *     finalises it, so what's left is a record only, kept for a while so it
 *     can be read back, then removed. An open monologue is never touched.
 *   - `pruneTerminalPrograms` — programs in a terminal status
 *     (`completed` / `cancelled` / `failed`) whose row + run history are now just
 *     history. Mirrors `sycamore program delete`, but age-gated and in bulk. It
 *     NEVER touches a program's `workspace_path` (operator data, not our debris).
 *
 * Both are age-gated (a conservative retention window), support a `dryRun`
 * preview that counts without deleting, and log what they removed. Recovery of a
 * mistaken prune is a whole-node backup concern, not a per-row undo — these rows
 * are old and inert by the time they're eligible.
 *
 * Every function handles child rows and inbound references EXPLICITLY rather than
 * relying on FK cascade, so correctness holds whether or not SQLite's
 * `foreign_keys` pragma is on and across the Postgres / MariaDB options.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { MILLIS_PER_DAY } from "../constants.js";
import { CONVERSATION_ORIGIN } from "../chat/turn-manager.js";
import { TERMINAL_PROGRAM_STATUSES } from "./types.js";

/** Shared options for a deterministic prune sweep. */
export interface PruneOptions {
  /** Rows whose `updated_at` is older than this many days are eligible. */
  retentionDays: number;
  /** Count what would be removed without deleting anything. */
  dryRun: boolean;
  /** Injectable clock (ISO-8601); defaults to now. */
  now?: string;
}

export interface EphemeralConversationPruneResult {
  /** Ephemeral conversations older than the cutoff (eligible set). */
  eligible: number;
  /** Conversations actually removed (0 on a dry run). */
  conversationsRemoved: number;
  /** Turn rows removed alongside them. */
  turnsRemoved: number;
  /** `program_runs.conversation_id` references nulled to preserve run history. */
  runsUnlinked: number;
  /** Eligible conversations skipped because a program still points at them. */
  skipped: number;
}

/** The status the dream gives a monologue when it closes it. */
const FINALIZED_STATUS = "finalized";

/** Same shape as the ephemeral sweep: the rows are removed the same way. */
export type FinalizedMonologuePruneResult = EphemeralConversationPruneResult;

/** What removing one conversation did, or why it was left in place. */
type ConversationRemoval =
  | { removed: true; turns: number; runsUnlinked: number }
  | { removed: false; reason: "program_parent" | "program_spawned"; programId: string };

export interface TerminalProgramPruneResult {
  /** Terminal programs older than the cutoff (eligible set). */
  eligible: number;
  /** Program rows actually removed (0 on a dry run). */
  programsRemoved: number;
  /** `program_runs` history rows removed alongside them. */
  runsRemoved: number;
}

/** The instant `retentionDays` before `now`, as an ISO-8601 string. */
function cutoffIso(retentionDays: number, now: string | undefined): string {
  const nowMs = new Date(now ?? new Date().toISOString()).getTime();
  return new Date(nowMs - retentionDays * MILLIS_PER_DAY).toISOString();
}

/**
 * Reap ephemeral conversations (program / silent-cron per-iteration threads)
 * older than the retention window. For each: null any `program_runs` reference
 * (keeping the run's summary as durable history), delete its turns, delete the
 * conversation. Skips — never force-deletes — a conversation a program still
 * claims as its parent, which an ephemeral iteration thread should never be.
 *
 * ISO-8601 UTC timestamps sort lexicographically, so the string `<` comparison
 * on `updated_at` is a chronological one.
 */
export async function pruneEphemeralConversations(
  db: Knex,
  opts: PruneOptions,
): Promise<EphemeralConversationPruneResult> {
  const cutoff = cutoffIso(opts.retentionDays, opts.now);

  // metadata is opaque JSON text, so we can't filter `ephemeral` in portable
  // SQL — narrow by age in the query, then confirm the flag in JS.
  const candidates = await db("conversations")
    .select("id", "metadata")
    .where("updated_at", "<", cutoff);

  const ephemeralIds: string[] = [];
  for (const row of candidates) {
    let meta: unknown;
    try {
      meta = JSON.parse(row.metadata as string);
    } catch (err) {
      log.warn("prune: skipping conversation with unparseable metadata", {
        conversationId: row.id,
        error: err,
      });
      continue;
    }
    if (meta && typeof meta === "object" && (meta as Record<string, unknown>).ephemeral === true) {
      ephemeralIds.push(row.id as string);
    }
  }

  const result: EphemeralConversationPruneResult = {
    eligible: ephemeralIds.length,
    conversationsRemoved: 0,
    turnsRemoved: 0,
    runsUnlinked: 0,
    skipped: 0,
  };

  if (opts.dryRun || ephemeralIds.length === 0) {
    log.info(
      opts.dryRun
        ? "prune: ephemeral conversations (preview)"
        : "prune: ephemeral conversations (nothing to reap)",
      {
        eligible: result.eligible,
        cutoff,
      },
    );
    return result;
  }

  await removeConversations(db, ephemeralIds, result, "ephemeral");

  const summary = {
    eligible: result.eligible,
    conversationsRemoved: result.conversationsRemoved,
    turnsRemoved: result.turnsRemoved,
    runsUnlinked: result.runsUnlinked,
    skipped: result.skipped,
    cutoff,
  };
  // Skips are logged one by one above; the summary repeats the count at warn
  // so a sweep that leaves things behind stands out in the nightly journal.
  if (result.skipped > 0) {
    log.warn("prune: ephemeral conversations (some left in place)", summary);
  } else {
    log.info("prune: ephemeral conversations", summary);
  }
  return result;
}

/**
 * Remove one conversation and its turns inside a transaction. History rows
 * that point at it (program runs, legacy trigger-queue rows) keep their
 * content and lose only the link. A conversation a program still claims as
 * its parent, or whose turn created a program, is left in place: the program
 * keeps its provenance.
 */
async function removeConversation(trx: Knex.Transaction, id: string): Promise<ConversationRemoval> {
  const parentRef = await trx("programs").where("parent_conversation_id", id).first("id");
  if (parentRef) {
    return { removed: false, reason: "program_parent", programId: parentRef.id as string };
  }

  const turnIds = (await trx("turns").where("conversation_id", id).select("id")).map(
    (row) => row.id as string,
  );

  const spawnedRef =
    turnIds.length > 0
      ? await trx("programs").whereIn("parent_turn_id", turnIds).first("id")
      : undefined;
  if (spawnedRef) {
    return { removed: false, reason: "program_spawned", programId: spawnedRef.id as string };
  }

  // History rows outlive the thread; only their links to it are cleared.
  // Every run records its resulting turn, and legacy silent-cron queue rows do
  // too, so both must let go of the turns before they can be deleted with
  // foreign keys on.
  const runsUnlinked = await trx("program_runs")
    .where("conversation_id", id)
    .update({ conversation_id: null });
  if (turnIds.length > 0) {
    await trx("program_runs")
      .whereIn("resulting_turn_id", turnIds)
      .update({ resulting_turn_id: null });
    await trx("trigger_queue")
      .whereIn("resulting_turn_id", turnIds)
      .update({ resulting_turn_id: null });
  }
  const turns = await trx("turns").where("conversation_id", id).delete();
  await trx("conversations").where("id", id).delete();
  return { removed: true, turns, runsUnlinked };
}

/**
 * Remove each conversation in its own transaction, so one unexpected
 * reference skips that row (logged) rather than aborting the nightly sweep.
 * Tallies into `result`.
 */
async function removeConversations(
  db: Knex,
  ids: readonly string[],
  result: EphemeralConversationPruneResult,
  kind: "ephemeral" | "monologue",
): Promise<void> {
  for (const id of ids) {
    try {
      const removal = await db.transaction((trx) => removeConversation(trx, id));
      if (!removal.removed) {
        log.warn(`prune: skipping ${kind} conversation a program still points at`, {
          conversationId: id,
          reason: removal.reason,
          programId: removal.programId,
        });
        result.skipped += 1;
        continue;
      }
      result.runsUnlinked += removal.runsUnlinked;
      result.turnsRemoved += removal.turns;
      result.conversationsRemoved += 1;
    } catch (err) {
      log.warn(`prune: failed to remove ${kind} conversation, leaving it in place`, {
        conversationId: id,
        error: err,
      });
      result.skipped += 1;
    }
  }
}

/**
 * Reap inner monologues (M50) the dream has finalised, once they're older than
 * the retention window. Their content reached memory when the dream closed
 * them (`short-term/self/`, then long-term), so the rows are only a record by
 * now. An open monologue is never selected, whatever its age.
 */
export async function pruneFinalizedMonologues(
  db: Knex,
  opts: PruneOptions,
): Promise<FinalizedMonologuePruneResult> {
  const cutoff = cutoffIso(opts.retentionDays, opts.now);
  const rows = (await db("conversations")
    .where("origin", CONVERSATION_ORIGIN.monologue)
    .where("status", FINALIZED_STATUS)
    .where("updated_at", "<", cutoff)
    .select("id")) as Array<{ id: string }>;
  const ids = rows.map((row) => row.id);

  const result: FinalizedMonologuePruneResult = {
    eligible: ids.length,
    conversationsRemoved: 0,
    turnsRemoved: 0,
    runsUnlinked: 0,
    skipped: 0,
  };
  if (opts.dryRun || ids.length === 0) {
    log.info(
      opts.dryRun
        ? "prune: finalised monologues (preview)"
        : "prune: finalised monologues (nothing to reap)",
      { eligible: result.eligible, cutoff },
    );
    return result;
  }

  await removeConversations(db, ids, result, "monologue");

  const summary = { ...result, cutoff };
  if (result.skipped > 0) {
    log.warn("prune: finalised monologues (some left in place)", summary);
  } else {
    log.info("prune: finalised monologues", summary);
  }
  return result;
}

/**
 * Reap terminal programs (`completed` / `cancelled` / `failed`) whose row has
 * been untouched since before the retention window, along with their
 * `program_runs` history. A terminal program's `updated_at` freezes at its
 * termination, so the age gate keys off it.
 *
 * This does NO filesystem work: a program's `workspace_path` is deliberately
 * never read or removed. That directory is frequently a live project (in the
 * queue_drain pattern it holds the queue, state, and findings), so deleting it
 * as a side effect of pruning a finished program row would destroy operator
 * work. Reclaiming a workspace is always an explicit operator action — do not
 * "helpfully" add an rm here.
 */
export async function pruneTerminalPrograms(
  db: Knex,
  opts: PruneOptions,
): Promise<TerminalProgramPruneResult> {
  const cutoff = cutoffIso(opts.retentionDays, opts.now);

  const eligibleRows = await db("programs")
    .select("id")
    .whereIn("status", TERMINAL_PROGRAM_STATUSES as readonly string[])
    .andWhere("updated_at", "<", cutoff);
  const ids = eligibleRows.map((r) => r.id as string);

  const result: TerminalProgramPruneResult = {
    eligible: ids.length,
    programsRemoved: 0,
    runsRemoved: 0,
  };

  if (opts.dryRun || ids.length === 0) {
    log.info(
      opts.dryRun
        ? "prune: terminal programs (preview)"
        : "prune: terminal programs (nothing to reap)",
      {
        eligible: result.eligible,
        cutoff,
      },
    );
    return result;
  }

  await db.transaction(async (trx) => {
    result.runsRemoved = await trx("program_runs").whereIn("program_id", ids).delete();
    result.programsRemoved = await trx("programs").whereIn("id", ids).delete();
  });

  log.info("prune: terminal programs", {
    eligible: result.eligible,
    programsRemoved: result.programsRemoved,
    runsRemoved: result.runsRemoved,
    cutoff,
  });
  return result;
}
