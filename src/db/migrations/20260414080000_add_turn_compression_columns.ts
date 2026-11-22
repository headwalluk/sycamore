import type { Knex } from "knex";

/**
 * Adds shadow columns to `turns` for per-field compression (M5b.9).
 *
 * When an oversized field is summarised by the active memory strategy,
 * the summary is written to the *_summary column for that field. The
 * request builder prefers the summary over the raw value when loading
 * conversation history.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("turns", (t) => {
    t.text("trigger_summary");
    t.text("assistant_blocks_summary");
    t.text("tool_results_summary");
    t.text("compressed_at");
    t.integer("compression_attempts").notNullable().defaultTo(0);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("turns", (t) => {
    t.dropColumn("trigger_summary");
    t.dropColumn("assistant_blocks_summary");
    t.dropColumn("tool_results_summary");
    t.dropColumn("compressed_at");
    t.dropColumn("compression_attempts");
  });
}
