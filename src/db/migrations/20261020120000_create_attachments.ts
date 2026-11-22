import type { Knex } from "knex";

/**
 * `attachments`: one row per file the agent attached to a chat reply with
 * `chat_attach` (M59).
 *
 * `stored_path` is the daemon's copy under `<data>/attachments/`, which is
 * what a fetch serves, checked against `sha256` first. `original_path` is
 * where the agent attached it from, kept for the record. `turn_id` is how a
 * `response` and `history_page` find a turn's attachments. When the prune
 * deletes the copy it sets `deleted_at` and keeps the row, so history can
 * still show the file as expired.
 *
 * `conversation_id` and `turn_id` deliberately have **no** foreign keys, for
 * the same reason as `uploads`: conversations can be pruned or discarded, and
 * a foreign key would block that.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("attachments", (t) => {
    t.text("id").primary();
    t.text("conversation_id").notNullable();
    t.text("turn_id").notNullable();
    t.text("original_path").notNullable();
    t.text("stored_path").notNullable();
    t.text("filename").notNullable();
    t.text("mime").notNullable();
    t.integer("size_bytes").notNullable();
    t.text("sha256").notNullable();
    t.text("created_at").notNullable();
    t.text("expires_at").notNullable();
    t.text("deleted_at");
    t.index(["turn_id"], "idx_attachments_turn");
    t.index(["conversation_id", "deleted_at"], "idx_attachments_conversation");
    t.index(["expires_at"], "idx_attachments_expires");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("attachments");
}
