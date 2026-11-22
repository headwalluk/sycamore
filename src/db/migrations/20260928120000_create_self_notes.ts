import type { Knex } from "knex";

/**
 * `self_notes`: short notes the agent leaves for its own inner monologue with
 * the `note_to_self` tool (M50).
 *
 * A chat turn writes a note; the next monologue program run claims every
 * unclaimed note in one transaction (setting `consumed_at` and
 * `consumed_by_conversation_id`) and reads them as its own earlier
 * observations. Housekeeping deletes consumed notes after a retention window.
 *
 * `source_conversation_id` and `consumed_by_conversation_id` deliberately have
 * **no** foreign keys, for the same reason as `catalog_reads`: program threads
 * are ephemeral and get pruned, and a foreign key would block the prune.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("self_notes", (t) => {
    t.text("id").primary();
    t.text("text").notNullable();
    t.text("source_conversation_id");
    t.text("source_contact_id");
    t.text("created_at").notNullable();
    t.text("consumed_at");
    t.text("consumed_by_conversation_id");
    t.index(["consumed_at", "created_at"], "idx_self_notes_consumed");
    t.index(["source_conversation_id", "created_at"], "idx_self_notes_source");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("self_notes");
}
