import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("cron_jobs", (table) => {
    table.text("id").primary();
    table.text("name").notNullable();
    table.text("description"); // optional longer description
    table.text("mode").notNullable(); // conversational / system
    table.text("schedule_expression").notNullable(); // crontab-style
    table.text("timezone").notNullable(); // IANA tz name, e.g. "Europe/London"
    table.text("target_principal_id").references("id").inTable("principals"); // required for conversational, null for system
    table.text("handler_path"); // required for system, null for conversational
    table.text("prompt"); // for conversational mode: the prompt template
    table.text("model_alias").notNullable();
    table.text("allowed_tools"); // JSON array, nullable — null means global default
    table.integer("enabled").notNullable().defaultTo(1); // SQLite has no native bool; 0/1
    table.text("created_at").notNullable();
    table.text("updated_at").notNullable();
    table.text("last_fired_at"); // nullable: last successful or attempted fire time
    table.text("last_status"); // success / failed / skipped / null
    table.text("next_fire_at"); // nullable: computed forward from schedule after each fire
    table.text("metadata").notNullable().defaultTo("{}"); // JSON: free-form

    // Primary scheduler query: enabled crons whose next fire time has passed.
    table.index(["enabled", "next_fire_at"], "idx_cron_jobs_enabled_next_fire");
    // Per-principal listing.
    table.index(["target_principal_id"], "idx_cron_jobs_principal");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("cron_jobs");
}
