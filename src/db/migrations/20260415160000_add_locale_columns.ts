import type { Knex } from "knex";

/**
 * Adds nullable `locale` columns to `conversations` and `tasks` for
 * M22a (locale plumbing). BCP-47 tags like `"en-GB"`, `"fr-FR"`.
 *
 * `NULL` is the "no override, use the next level up" signal — the
 * locale resolver walks task → conversation → global → host OS → hard
 * fallback, so a null column silently inherits from the operator's
 * `agent.locale` (or the host OS `LANG`). Defaulting to a concrete
 * value here would freeze every existing row at the current global
 * default and stop later changes from propagating.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("conversations", (t) => {
    t.text("locale");
  });
  await knex.schema.alterTable("tasks", (t) => {
    t.text("locale");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("conversations", (t) => {
    t.dropColumn("locale");
  });
  await knex.schema.alterTable("tasks", (t) => {
    t.dropColumn("locale");
  });
}
