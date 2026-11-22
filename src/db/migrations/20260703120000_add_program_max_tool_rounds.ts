import type { Knex } from "knex";

/**
 * Per-program `max_tool_rounds` override on `programs`.
 *
 * A program iteration runs its prompt through the tool-loop dispatcher, which
 * caps the number of tool rounds before it force-terminates the turn. Programs
 * previously inherited the *conversational* default (`DEFAULT_MAX_TOOL_ROUNDS`
 * = 20) because `run-iteration` passed no explicit cap — far too low for
 * compute-heavy work like codebase analysis, which routinely blew the ceiling
 * and got its final state stripped. Tasks (which programs replaced) used 50.
 *
 * This column lets a program carry its own ceiling:
 *   - NULL  → use the program default (`PROGRAM_ITERATION_MAX_TOOL_ROUNDS` = 50).
 *   - N     → that many rounds, clamped to `PROGRAM_MAX_TOOL_ROUNDS_CEILING`.
 *
 * Nullable so existing rows keep the sensible default without a backfill, and
 * so "unset" stays distinguishable from "explicitly set to the default".
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("programs", (t) => {
    t.integer("max_tool_rounds").nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("programs", (t) => {
    t.dropColumn("max_tool_rounds");
  });
}
