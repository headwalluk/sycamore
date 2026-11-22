import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("turns", (t) => {
    t.text("id").primary();
    t.text("conversation_id").notNullable().references("id").inTable("conversations");
    t.integer("sequence").notNullable();
    t.text("created_at").notNullable();
    t.text("completed_at");
    t.text("trigger_kind").notNullable();
    t.text("trigger").notNullable();
    t.text("assistant_blocks").notNullable().defaultTo("[]");
    t.text("tool_results").notNullable().defaultTo("[]");
    t.text("model_alias").notNullable();
    t.text("provider_name");
    t.text("model");
    t.text("usage");
    t.integer("cost_estimate_micros");
    t.text("raw_request");
    t.text("raw_response");

    t.unique(["conversation_id", "sequence"]);
    t.index(["trigger_kind", "created_at"]);
    t.index(["created_at"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("turns");
}
