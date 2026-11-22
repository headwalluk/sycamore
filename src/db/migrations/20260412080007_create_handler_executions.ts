import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("handler_executions", (table) => {
    table.text("id").primary();
    table.text("trigger_id").references("id").inTable("trigger_queue");
    table.text("handler_path").notNullable(); // absolute path to the runbook file used
    table.text("event_type").notNullable(); // copied from trigger for fast querying
    table.text("source").notNullable(); // copied from trigger for fast querying
    table.text("severity"); // nullable — not all events carry severity
    table.text("created_at").notNullable();
    table.text("completed_at"); // nullable while in-flight
    table.text("assistant_blocks").notNullable().defaultTo("[]"); // JSON array
    table.text("tool_results").notNullable().defaultTo("[]"); // JSON array
    table.text("model_alias").notNullable();
    table.text("provider_name"); // recorded after dispatch
    table.text("model"); // recorded after dispatch
    table.text("usage").notNullable().defaultTo("{}"); // JSON: token counts
    table.integer("cost_estimate_micros"); // nullable
    table.text("raw_request"); // JSON, for replay/audit
    table.text("raw_response"); // JSON, for replay/audit
    table.text("escalations").notNullable().defaultTo("[]"); // JSON array of side-effect refs

    // Audit: "show me all handler runs for this event type"
    table.index(["event_type", "created_at"], "idx_handler_exec_event_type_created");
    // Audit: "show me all critical events from today"
    table.index(["severity", "created_at"], "idx_handler_exec_severity_created");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("handler_executions");
}
