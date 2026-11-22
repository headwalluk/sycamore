import type { Knex } from "knex";

/**
 * `memory_changes`: one row per change event (M56), something that stopped
 * being true ("WhatsApp was removed from Sycamore, 2026-10-11").
 *
 * The dream (or `sycamore memory changes scan`) records each event as
 * `pending` with a few search terms. The change sweep at the end of each
 * dream finds the memory files that mention the terms, fixes the affected
 * lines, and marks the event `applied`, `skipped` or `failed`. `result` holds
 * JSON: the files edited, operator-owned files flagged for attention, or the
 * reason it was skipped or failed. `attempts` caps the retries.
 *
 * Rows are small and kept as the record of what changed and when.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("memory_changes", (t) => {
    t.text("id").primary();
    t.text("summary").notNullable();
    t.text("changed_on").notNullable();
    t.text("terms").notNullable();
    t.text("source").notNullable();
    t.text("status").notNullable();
    t.integer("attempts").notNullable().defaultTo(0);
    t.text("result");
    t.text("created_at").notNullable();
    t.text("applied_at");
    t.index(["status", "created_at"], "idx_memory_changes_status");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("memory_changes");
}
