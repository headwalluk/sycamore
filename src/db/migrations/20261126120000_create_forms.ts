import type { Knex } from "knex";

/**
 * `forms`: one row per input form opened in a conversation, by the agent's `form_open` or a
 * person's `/setup`.
 *
 * `definition` is the form as shown: checked, with any helper params filled in. `result` holds
 * what came back for the agent (plain values and the names of secrets stored), never a secret's
 * value. `agent_told_at` records that an expired form was mentioned on the conversation's next
 * turn, so it's mentioned once.
 *
 * No foreign key on `conversation_id`, as for `uploads` and `attachments`: conversations can be
 * pruned or discarded, and a foreign key would block that.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("forms", (table) => {
    table.text("id").primary();
    table.text("conversation_id").notNullable();
    table.text("contact_id");
    table.text("source").notNullable();
    table.text("helper_slug");
    table.text("form_name");
    table.text("definition").notNullable();
    table.text("status").notNullable();
    table.text("created_at").notNullable();
    table.text("expires_at").notNullable();
    table.text("answered_at");
    table.text("result");
    table.text("agent_told_at");
    table.index(["conversation_id", "status"], "idx_forms_conversation_status");
    table.index(["status", "expires_at"], "idx_forms_status_expires");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable("forms");
}
