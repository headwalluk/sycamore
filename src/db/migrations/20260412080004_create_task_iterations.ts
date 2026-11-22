import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("task_iterations", (t) => {
    t.text("id").primary();
    t.text("task_id").notNullable().references("id").inTable("tasks");
    t.integer("sequence").notNullable();
    t.text("created_at").notNullable();
    t.text("completed_at");
    t.text("trigger_reason").notNullable();
    t.text("assistant_blocks").notNullable().defaultTo("[]");
    t.text("tool_results").notNullable().defaultTo("[]");
    t.text("self_summary");
    t.text("next_run_directive");
    t.text("provider_name");
    t.text("model");
    t.text("usage");
    t.integer("cost_estimate_micros");
    t.text("raw_request");
    t.text("raw_response");

    t.unique(["task_id", "sequence"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("task_iterations");
}
