import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("memory_strategy_state", (table) => {
    table.text("id").primary();
    table.text("strategy_name").notNullable(); // e.g. "standard-2026-04"
    table.text("scope_kind").notNullable(); // conversation / task / global
    table.text("scope_id").notNullable(); // conversation ID, task ID, or "_global"
    table.text("state").notNullable().defaultTo("{}"); // strategy-specific JSON
    table.text("updated_at").notNullable();

    // Each strategy has one state row per scope.
    table.unique(["strategy_name", "scope_kind", "scope_id"], {
      indexName: "idx_memory_state_strategy_scope",
    });
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("memory_strategy_state");
}
