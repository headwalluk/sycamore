import type { Knex } from "knex";

/**
 * `uploads`: one row per file that arrived over the socket `upload` message
 * (M55), whether it was saved or refused at the scan.
 *
 * `saved_path` is where the daemon put the file in `~/Downloads/`. The
 * waiting-file note checks that path on each human message in
 * `conversation_id`, and `noted_count` counts the notes so far against
 * `[uploads] reminder_max_messages`. Rows are small and kept as the record of
 * what arrived.
 *
 * `conversation_id` deliberately has **no** foreign key, for the same reason
 * as `self_notes`: conversations can be pruned or discarded, and a foreign
 * key would block that.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("uploads", (t) => {
    t.text("id").primary();
    t.text("conversation_id").notNullable();
    t.text("contact_id");
    t.text("principal_id");
    t.text("original_filename").notNullable();
    t.text("saved_path");
    t.integer("size_bytes").notNullable();
    t.text("sha256").notNullable();
    t.text("scan_result").notNullable();
    t.integer("noted_count").notNullable().defaultTo(0);
    t.text("created_at").notNullable();
    t.index(["conversation_id", "created_at"], "idx_uploads_conversation");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("uploads");
}
