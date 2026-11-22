/**
 * Self notes (M50): the queue between chat turns and the inner monologue.
 *
 * `note_to_self` inserts a row; a monologue program run claims every
 * unclaimed row in one transaction and renders them into its trigger message;
 * housekeeping deletes consumed rows after a retention window and reports
 * daily stats.
 */

import { randomUUID } from "node:crypto";
import type { Knex } from "knex";

export const SELF_NOTES_TABLE = "self_notes";

/** A note as the rest of the system sees it. */
export interface SelfNote {
  id: string;
  text: string;
  sourceConversationId: string | null;
  sourceContactId: string | null;
  /** ISO-8601. */
  createdAt: string;
  /** ISO-8601, or null while the note is waiting to be read. */
  consumedAt: string | null;
  consumedByConversationId: string | null;
}

interface SelfNoteRow {
  id: string;
  text: string;
  source_conversation_id: string | null;
  source_contact_id: string | null;
  created_at: string;
  consumed_at: string | null;
  consumed_by_conversation_id: string | null;
}

export interface SelfNoteInput {
  text: string;
  sourceConversationId: string | null;
  sourceContactId: string | null;
  /** ISO-8601; defaults to now. */
  createdAt?: string;
}

/** Daily numbers for the housekeeping summary. */
export interface SelfNoteStats {
  written: number;
  consumed: number;
  pending: number;
  /** Source conversations by notes written in the window, busiest first. */
  topSources: { conversationId: string | null; notes: number }[];
}

function parseSelfNoteRow(row: SelfNoteRow): SelfNote {
  return {
    id: row.id,
    text: row.text,
    sourceConversationId: row.source_conversation_id,
    sourceContactId: row.source_contact_id,
    createdAt: row.created_at,
    consumedAt: row.consumed_at,
    consumedByConversationId: row.consumed_by_conversation_id,
  };
}

/** Insert one note. Returns its id. Caps are the caller's job (the tool). */
export async function insertSelfNote(db: Knex, input: SelfNoteInput): Promise<string> {
  const id = randomUUID();
  await db(SELF_NOTES_TABLE).insert({
    id,
    text: input.text,
    source_conversation_id: input.sourceConversationId,
    source_contact_id: input.sourceContactId,
    created_at: input.createdAt ?? new Date().toISOString(),
    consumed_at: null,
    consumed_by_conversation_id: null,
  });
  return id;
}

/** How many notes one conversation has written since `sinceIso`. */
export async function countNotesFromConversationSince(
  db: Knex,
  conversationId: string,
  sinceIso: string,
): Promise<number> {
  const row = (await db(SELF_NOTES_TABLE)
    .where("source_conversation_id", conversationId)
    .andWhere("created_at", ">=", sinceIso)
    .count({ n: "*" })
    .first()) as { n: number | string } | undefined;
  return Number(row?.n ?? 0);
}

/** How many notes are waiting to be read. */
export async function countPendingNotes(db: Knex): Promise<number> {
  const row = (await db(SELF_NOTES_TABLE).whereNull("consumed_at").count({ n: "*" }).first()) as
    { n: number | string } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Claim every unread note for one monologue conversation, oldest first. The
 * select and the update share a transaction, so two claimers can never both
 * get the same note.
 */
export async function claimPendingNotes(
  db: Knex,
  consumedByConversationId: string,
  nowIso: string = new Date().toISOString(),
): Promise<SelfNote[]> {
  return db.transaction(async (trx) => {
    const rows = (await trx(SELF_NOTES_TABLE)
      .whereNull("consumed_at")
      .orderBy([
        { column: "created_at", order: "asc" },
        { column: "id", order: "asc" },
      ])
      .select("*")) as SelfNoteRow[];
    if (rows.length === 0) return [];

    const ids = rows.map((row) => row.id);
    await trx(SELF_NOTES_TABLE).whereIn("id", ids).update({
      consumed_at: nowIso,
      consumed_by_conversation_id: consumedByConversationId,
    });
    return rows.map((row) =>
      parseSelfNoteRow({
        ...row,
        consumed_at: nowIso,
        consumed_by_conversation_id: consumedByConversationId,
      }),
    );
  });
}

/**
 * Put claimed notes back in the queue. Used when the monologue run that
 * claimed them fails, so a failed run never loses notes.
 */
export async function releaseClaimedNotes(db: Knex, noteIds: readonly string[]): Promise<void> {
  if (noteIds.length === 0) return;
  await db(SELF_NOTES_TABLE)
    .whereIn("id", [...noteIds])
    .update({ consumed_at: null, consumed_by_conversation_id: null });
}

/** Delete consumed notes claimed before `olderThanIso`. Returns the count removed. */
export async function sweepConsumedNotes(db: Knex, olderThanIso: string): Promise<number> {
  return db(SELF_NOTES_TABLE)
    .whereNotNull("consumed_at")
    .andWhere("consumed_at", "<", olderThanIso)
    .delete();
}

/** How many unread notes were written before `olderThanIso`. */
export async function countStalePendingNotes(db: Knex, olderThanIso: string): Promise<number> {
  const row = (await db(SELF_NOTES_TABLE)
    .whereNull("consumed_at")
    .andWhere("created_at", "<", olderThanIso)
    .count({ n: "*" })
    .first()) as { n: number | string } | undefined;
  return Number(row?.n ?? 0);
}

/** Numbers for the window starting at `sinceIso`. `topLimit` caps `topSources`. */
export async function selfNoteStatsSince(
  db: Knex,
  sinceIso: string,
  topLimit: number,
): Promise<SelfNoteStats> {
  const written = (await db(SELF_NOTES_TABLE)
    .where("created_at", ">=", sinceIso)
    .count({ n: "*" })
    .first()) as { n: number | string } | undefined;
  const consumed = (await db(SELF_NOTES_TABLE)
    .where("consumed_at", ">=", sinceIso)
    .count({ n: "*" })
    .first()) as { n: number | string } | undefined;
  const sourceRows = (await db(SELF_NOTES_TABLE)
    .where("created_at", ">=", sinceIso)
    .select("source_conversation_id")
    .count({ notes: "*" })
    .groupBy("source_conversation_id")
    .orderBy([
      { column: "notes", order: "desc" },
      { column: "source_conversation_id", order: "asc" },
    ])
    .limit(topLimit)) as { source_conversation_id: string | null; notes: number | string }[];

  return {
    written: Number(written?.n ?? 0),
    consumed: Number(consumed?.n ?? 0),
    pending: await countPendingNotes(db),
    topSources: sourceRows.map((row) => ({
      conversationId: row.source_conversation_id,
      notes: Number(row.notes),
    })),
  };
}
