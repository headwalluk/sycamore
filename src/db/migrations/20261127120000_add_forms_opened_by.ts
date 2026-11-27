import type { Knex } from "knex";

/**
 * `forms.opened_by`: who opened the form, `agent` (its `form_open`) or `person` (`/setup`). A
 * form the person opened and then cancelled starts no turn, and its expiry isn't mentioned to the
 * agent, since the agent never asked. The index finds a contact's waiting forms for
 * `client_hello_ack`.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("forms", (table) => {
    table.text("opened_by").notNullable().defaultTo("agent");
    table.index(["contact_id", "status"], "idx_forms_contact_status");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("forms", (table) => {
    table.dropIndex(["contact_id", "status"], "idx_forms_contact_status");
    table.dropColumn("opened_by");
  });
}
