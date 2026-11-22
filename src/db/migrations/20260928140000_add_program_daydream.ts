import type { Knex } from "knex";

/**
 * The daydream schedule (M50.1).
 *
 *   - `programs.skip_when_no_notes`: per-program skip rule. `null` (every
 *     existing row) means "the default for this program's conversation mode":
 *     on for monologue programs, off otherwise. `true` / `false` is an explicit
 *     choice that survives a later change of conversation mode.
 *   - `program_runs.daydream`: whether the run was started by the daydream
 *     timer. The timer derives its state from these rows (the time of the last
 *     daydream attempt, and how many daydreams ran today), so that state
 *     survives a restart without a separate table.
 *
 * `schedule_kind = "daydream"` needs no column: a daydream program carries no
 * timing fields.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("programs", (t) => {
    t.boolean("skip_when_no_notes").nullable();
  });
  await knex.schema.alterTable("program_runs", (t) => {
    t.boolean("daydream").notNullable().defaultTo(false);
    t.index(["daydream", "started_at"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("program_runs", (t) => {
    t.dropIndex(["daydream", "started_at"]);
    t.dropColumn("daydream");
  });
  await knex.schema.alterTable("programs", (t) => {
    t.dropColumn("skip_when_no_notes");
  });
}
