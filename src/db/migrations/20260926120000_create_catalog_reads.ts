import type { Knex } from "knex";

/**
 * `catalog_reads`: one row each time the model opens a catalog entry with
 * `catalog_read` (M49).
 *
 * This is the usefulness signal long-term memory never had. Topics used to be
 * injected passively, so nothing showed which ones the agent actually used.
 * Counting reads per entry is what pin suggestions (and later, automatic
 * pinning) are based on.
 *
 * `conversation_id` deliberately has **no** foreign key. Program iteration
 * threads are ephemeral and get pruned; a foreign key here would block that
 * prune, exactly as `program_runs.resulting_turn_id` did before v0.51.1. The
 * read history is meant to outlive the threads it came from.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("catalog_reads", (t) => {
    t.text("id").primary();
    t.text("catalog").notNullable();
    t.text("entry").notNullable();
    t.text("conversation_id");
    t.text("read_at").notNullable();
    t.index(["catalog", "entry"], "idx_catalog_reads_entry");
    t.index(["read_at"], "idx_catalog_reads_read_at");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("catalog_reads");
}
