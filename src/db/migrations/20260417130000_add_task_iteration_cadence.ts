import type { Knex } from "knex";

/**
 * Adds a nullable `iteration_cadence_seconds` column to `tasks` for
 * M9.18 (per-task iteration cadence override).
 *
 * Operators configure a global default via
 * `[tasks].default_iteration_cadence_seconds` in `sycamore.toml`.
 * Individual tasks can now override that default with their own
 * cadence — e.g. test tasks that want short iteration gaps, or
 * long-running background work that wants longer ones.
 *
 * `NULL` means "use the operator's global default"; a positive
 * integer means "use this cadence for this task, in seconds". The
 * request builder prefers the per-task value when rendering the
 * cadence hint in the task-context system prompt, so there's no
 * text-parsing of the task goal required.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("tasks", (t) => {
    t.integer("iteration_cadence_seconds");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("tasks", (t) => {
    t.dropColumn("iteration_cadence_seconds");
  });
}
