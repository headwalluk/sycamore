import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("tasks", (t) => {
    t.text("id").primary();
    t.text("parent_conversation_id").references("id").inTable("conversations");
    t.text("parent_turn_id").references("id").inTable("turns");
    t.text("principal_id").notNullable().references("id").inTable("principals");
    t.text("name").notNullable();
    t.text("goal").notNullable();
    t.text("status").notNullable().defaultTo("pending");
    t.text("workspace_path").notNullable();
    t.text("model_alias").notNullable();
    t.text("allowed_tools").notNullable().defaultTo("[]");
    t.text("genesis_snapshot").notNullable();
    t.integer("iteration_count").notNullable().defaultTo(0);
    t.text("next_run_at");
    t.text("created_at").notNullable();
    t.text("updated_at").notNullable();
    t.text("completed_at");
    t.text("metadata").notNullable().defaultTo("{}");

    t.index(["status", "next_run_at"]);
    t.index(["parent_conversation_id"]);
    t.index(["principal_id", "status"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("tasks");
}
