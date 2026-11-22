import type { Knex } from "knex";

/**
 * The M46.1 teardown: drop the tables the old tasks and crons used.
 *
 * Programs replaced both in v0.46.0, and `sycamore program migrate` copied
 * every task and cron job into a program. Nothing has read or written these
 * tables since, apart from that migration, which is deleted with them.
 * `handler_executions` was for system crons and was never written.
 *
 * Any old cron or task-report trigger still waiting in `trigger_queue` is
 * marked `skipped` first, so the trigger runner never meets one whose cron
 * no longer exists. The rows themselves stay, like every other finished
 * trigger, and so do old turns with a `cron` or `task_report` trigger: they
 * are history, and `src/chat/triggers.ts` still renders them.
 *
 * Children are dropped before parents (`task_iterations` refers to `tasks`).
 *
 * `down` recreates the four tables **empty**, exactly as the migrations that
 * built them left them (20260412080003 to 20260429180000), so those older
 * migrations can still roll back after it. The schema is written out here
 * rather than imported from them: knex loads migrations with Node's own
 * loader, which can't resolve one migration importing another. The data
 * doesn't come back: for that, restore a backup taken before this migration.
 */
const LEGACY_TABLES = ["task_iterations", "tasks", "handler_executions", "cron_jobs"] as const;
const LEGACY_TRIGGER_KINDS = ["cron", "task_report"] as const;
const UNFINISHED_TRIGGER_STATUSES = ["pending", "processing"] as const;

export async function up(knex: Knex): Promise<void> {
  await knex("trigger_queue")
    .whereIn("kind", LEGACY_TRIGGER_KINDS)
    .whereIn("status", UNFINISHED_TRIGGER_STATUSES)
    .update({
      status: "skipped",
      processed_at: new Date().toISOString(),
      last_error: "Legacy cron and task triggers were retired by the programs teardown",
    });

  for (const table of LEGACY_TABLES) {
    await knex.schema.dropTableIfExists(table);
  }
}

export async function down(knex: Knex): Promise<void> {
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
    t.text("parent_task_id").references("id").inTable("tasks");
    t.text("escalation_model_alias");
    t.text("active_model_alias");
    t.integer("max_iteration_seconds").notNullable().defaultTo(600);
    t.text("locale");
    t.integer("iteration_cadence_seconds");

    t.index(["status", "next_run_at"]);
    t.index(["parent_conversation_id"]);
    t.index(["principal_id", "status"]);
  });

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

  await knex.schema.createTable("handler_executions", (t) => {
    t.text("id").primary();
    t.text("trigger_id").references("id").inTable("trigger_queue");
    t.text("handler_path").notNullable();
    t.text("event_type").notNullable();
    t.text("source").notNullable();
    t.text("severity");
    t.text("created_at").notNullable();
    t.text("completed_at");
    t.text("assistant_blocks").notNullable().defaultTo("[]");
    t.text("tool_results").notNullable().defaultTo("[]");
    t.text("model_alias").notNullable();
    t.text("provider_name");
    t.text("model");
    t.text("usage").notNullable().defaultTo("{}");
    t.integer("cost_estimate_micros");
    t.text("raw_request");
    t.text("raw_response");
    t.text("escalations").notNullable().defaultTo("[]");

    t.index(["event_type", "created_at"], "idx_handler_exec_event_type_created");
    t.index(["severity", "created_at"], "idx_handler_exec_severity_created");
  });

  await knex.schema.createTable("cron_jobs", (t) => {
    t.text("id").primary();
    t.text("name").notNullable();
    t.text("description");
    t.text("mode").notNullable();
    t.text("schedule_expression").notNullable();
    t.text("timezone").notNullable();
    t.text("target_principal_id").references("id").inTable("principals");
    t.text("handler_path");
    t.text("prompt");
    t.text("model_alias").notNullable();
    t.text("allowed_tools");
    t.integer("enabled").notNullable().defaultTo(1);
    t.text("created_at").notNullable();
    t.text("updated_at").notNullable();
    t.text("last_fired_at");
    t.text("last_status");
    t.text("next_fire_at");
    t.text("metadata").notNullable().defaultTo("{}");
    t.text("delivery_mode").notNullable().defaultTo("auto");

    t.index(["enabled", "next_fire_at"], "idx_cron_jobs_enabled_next_fire");
    t.index(["target_principal_id"], "idx_cron_jobs_principal");
  });
}
