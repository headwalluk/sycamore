/**
 * M46.1 — the unified `programs` model (replaces tasks + cron_jobs).
 *
 * A program is "a prompt invoked in the future", parameterised on cadence /
 * lifecycle / termination — the union of what tasks and crons each expressed
 * separately. The load-bearing decisions are commented inline here.
 *
 * This migration is ADDITIVE — it does not touch `tasks` or `cron_jobs`, which
 * keep running until a later chunk migrates their rows in and retires them.
 *
 * Portable Knex DSL only (SQLite default + Postgres/MariaDB): `text` for all
 * string/JSON columns, `integer` for booleans (0/1), no raw SQL, no specificType.
 */

import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("programs", (t) => {
    t.text("id").primary();
    // Owner = provenance + default delivery recipient. Gates nothing (per-user
    // permissions are V2); programs run under the single agent's authority.
    t.text("owner_principal_id").notNullable().references("id").inTable("principals");
    // Genesis: the conversation/turn that spawned the program (null when
    // operator/CLI-created). Carried from tasks; crons never had it.
    t.text("parent_conversation_id").references("id").inTable("conversations");
    t.text("parent_turn_id").references("id").inTable("turns");

    t.text("name").notNullable();
    t.text("description");
    // The future-invoked prompt (unifies task.goal + cron.prompt).
    t.text("prompt").notNullable();

    // Run shape: recurring (forever) | queue_drain (until empty, resume on
    // enqueue) | once (fire then terminate).
    t.text("shape").notNullable().defaultTo("recurring");

    // Schedule — a tagged union discriminated by schedule_kind:
    //   interval → interval_seconds   (finish-to-start cadence; can't overlap)
    //   cron     → cron_expression + timezone   (wall-clock; overrun → skip)
    //   once     → run_at   (a single wall-clock instant)
    t.text("schedule_kind").notNullable();
    t.integer("interval_seconds");
    t.text("cron_expression");
    t.text("timezone");
    t.text("run_at");

    // Execution parameters (mutable between iterations via the run directive).
    t.text("model_alias").notNullable();
    // JSON array as text, or NULL = "use the global default tool set" (the cron
    // semantic). An explicit [] means no tools; [list] means exactly those.
    t.text("allowed_tools");
    t.integer("max_iteration_seconds").notNullable().defaultTo(600);
    // Arbitrary operator/agent-chosen path or null — never a managed tree.
    t.text("workspace_path");
    t.text("delivery_mode").notNullable().defaultTo("auto"); // auto | silent

    // Lifecycle. The status machine is the real lifecycle; `completed` is
    // meaningful only for once/until-done, not recurring.
    t.text("status").notNullable().defaultTo("active"); // active|paused|blocked|completed|cancelled|failed
    // Single-iteration-concurrency lock: set while a run is in-flight, else
    // null. Staleness is detectable via max_iteration_seconds (crash recovery).
    t.text("running_since");

    // Scheduling + run state (unifies tasks.next_run_at + crons.next_fire_at).
    t.text("next_run_at");
    t.text("last_run_at");
    t.text("last_status"); // ok | failed | skipped — quick health view; detail in program_runs
    t.integer("run_count").notNullable().defaultTo(0);

    // Inter-iteration control-plane scratch — small, control-only (retry count,
    // phase, last-error). NOT domain state (that lives in the workspace).
    t.text("vars").notNullable().defaultTo("{}"); // JSON object as text

    t.text("metadata").notNullable().defaultTo("{}"); // JSON object as text, free-form

    t.text("created_at").notNullable();
    t.text("updated_at").notNullable();
    t.text("completed_at"); // when a terminal status was reached

    // Scheduler scans due programs by (status, next_run_at); list by owner.
    t.index(["status", "next_run_at"]);
    t.index(["owner_principal_id", "status"]);
  });

  // Per-run history — the observability substrate. Replaces task_iterations +
  // the (empty) handler_executions. A row is written per completed/skipped run,
  // with a clean DB-authoritative `sequence` (the LLM's self-reported counter
  // drifts and is not load-bearing).
  await knex.schema.createTable("program_runs", (t) => {
    t.text("id").primary();
    t.text("program_id").notNullable().references("id").inTable("programs");
    t.integer("sequence").notNullable(); // monotonic per program

    t.text("status").notNullable(); // ok | failed | skipped
    t.text("started_at").notNullable();
    t.text("ended_at");

    t.text("model_alias");
    t.text("usage"); // JSON: token usage (input/output/cache) as text
    t.text("error"); // message/category when status = failed
    // The program's own conversation for this run, and the turn it produced —
    // the link the agent / CLI follows to answer "why did this run fail?".
    t.text("conversation_id").references("id").inTable("conversations");
    t.text("resulting_turn_id").references("id").inTable("turns");
    // Did the declared terminal delivery fire? 0/1, null = not applicable.
    // (Delivery enforcement lands in M46.2; the column is here so runs can
    // record it from the start.)
    t.integer("delivered");
    t.text("summary"); // one-line outcome, optional (agent-authored)

    t.text("created_at").notNullable();

    t.index(["program_id", "sequence"]);
    t.index(["program_id", "started_at"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  // program_runs FK-references programs — drop the child first.
  await knex.schema.dropTableIfExists("program_runs");
  await knex.schema.dropTableIfExists("programs");
}
