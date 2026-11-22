import type { Knex } from "knex";

/**
 * `programs.conversation_mode` (M50): where a program's runs happen.
 *
 *   - `ephemeral` (the default, and every existing row): a fresh, single-use
 *     conversation per run, as before.
 *   - `monologue`: the agent's persistent inner monologue, which is
 *     consolidated and dreamt like a chat, so what the run thought about is
 *     remembered.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("programs", (t) => {
    t.text("conversation_mode").notNullable().defaultTo("ephemeral");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("programs", (t) => {
    t.dropColumn("conversation_mode");
  });
}
