import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("trigger_queue", (table) => {
    table.text("id").primary();
    table.text("kind").notNullable(); // event / timer / self / inbound / task_report
    table.text("target_kind").notNullable(); // conversation / handler
    table.text("target_id").notNullable();
    table.text("payload").notNullable(); // JSON trigger body
    table.text("enqueued_at").notNullable();
    table.text("not_before").notNullable(); // earliest dispatch time
    table.text("status").notNullable().defaultTo("pending"); // pending / processing / done / failed
    table.text("picked_up_at");
    table.text("processed_at");
    table.integer("attempts").notNullable().defaultTo(0);
    table.text("last_error");
    table.text("resulting_turn_id").references("id").inTable("turns");

    // Primary scheduler query: find pending work that's ready.
    table.index(["status", "not_before"], "idx_trigger_queue_status_not_before");
    // Lookup: what's queued for a given target?
    table.index(["target_kind", "target_id"], "idx_trigger_queue_target");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("trigger_queue");
}
