/**
 * Catalog read counting (M49).
 *
 * Every `catalog_read` by the model is recorded, so we can tell which entries
 * are actually used. For long-term memory that's the signal behind pin
 * suggestions. See the `catalog_reads` migration for why there's no foreign key
 * on the conversation.
 */

import { randomUUID } from "node:crypto";
import type { Knex } from "knex";

export const CATALOG_READS_TABLE = "catalog_reads";

export interface CatalogReadInput {
  catalog: string;
  entry: string;
  conversationId: string | null;
  /** ISO-8601; defaults to now. */
  readAt?: string;
}

export interface CatalogReadStats {
  entry: string;
  /** Total reads in the window. */
  reads: number;
  /** Distinct conversations that read the entry in the window. */
  conversations: number;
  /** Most recent read, ISO-8601. */
  lastReadAt: string;
}

/** Record one read. */
export async function recordCatalogRead(db: Knex, input: CatalogReadInput): Promise<void> {
  await db(CATALOG_READS_TABLE).insert({
    id: randomUUID(),
    catalog: input.catalog,
    entry: input.entry,
    conversation_id: input.conversationId,
    read_at: input.readAt ?? new Date().toISOString(),
  });
}

/**
 * Read statistics per entry for one catalog, most-read first. `sinceIso`
 * limits the window; omit it for all time.
 */
export async function catalogReadStats(
  db: Knex,
  catalog: string,
  sinceIso?: string,
): Promise<CatalogReadStats[]> {
  let query = db(CATALOG_READS_TABLE)
    .where("catalog", catalog)
    .select("entry")
    .count({ reads: "*" })
    .countDistinct({ conversations: "conversation_id" })
    .max({ lastReadAt: "read_at" })
    .groupBy("entry")
    .orderBy([
      { column: "reads", order: "desc" },
      { column: "entry", order: "asc" },
    ]);
  if (sinceIso) query = query.andWhere("read_at", ">=", sinceIso);

  const rows = (await query) as {
    entry: string;
    reads: number | string;
    conversations: number | string;
    lastReadAt: string;
  }[];
  return rows.map((row) => ({
    entry: row.entry,
    reads: Number(row.reads),
    conversations: Number(row.conversations),
    lastReadAt: row.lastReadAt,
  }));
}
