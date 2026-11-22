import type { Knex } from "knex";

/**
 * Extend the `tasks` table with the fields decided for M9 (2026-04-14).
 *
 *   - parent_task_id          — supports cross-task spawning (a task can
 *                               create another task via the same task_create
 *                               tool a conversation or handler would use).
 *   - escalation_model_alias  — a stronger model alias the agent can switch
 *                               to via the task_set_model tool after a hard
 *                               step or failed iteration.
 *   - active_model_alias      — the currently-selected alias. Resolves to
 *                               `model_alias` when null. Persisted so
 *                               escalation survives across iterations.
 *   - max_iteration_seconds   — per-task wall-clock cap per iteration.
 *                               Default 600 (10 minutes) — most workflows
 *                               should fit inside this; longer runs
 *                               (e.g. multi-source web scans) can raise it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("tasks", (t) => {
    t.text("parent_task_id").references("id").inTable("tasks");
    t.text("escalation_model_alias");
    t.text("active_model_alias");
    t.integer("max_iteration_seconds").notNullable().defaultTo(600);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("tasks", (t) => {
    t.dropColumn("parent_task_id");
    t.dropColumn("escalation_model_alias");
    t.dropColumn("active_model_alias");
    t.dropColumn("max_iteration_seconds");
  });
}
