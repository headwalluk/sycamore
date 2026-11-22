import type { Knex } from "knex";

/**
 * Add `conversations.origin` — the immutable provenance of a
 * conversation: which surface created it. Distinct from `gateway_kind`
 * (a routing binding: where replies go) and from `surface` on a live
 * request (which adapter is handling it). Set once at creation, never
 * mutated.
 *
 * Why: resume logic (socket welcome, socket `/chat` fallback, HTTP
 * `/events` fallback) previously keyed on `gateway_kind IS NULL` as a
 * proxy for "an interactive operator conversation". That proxy is too
 * broad — a silent-cron firing also creates a non-gateway conversation,
 * so `sycamore chat` would resume straight into a cron's ephemeral
 * thread (observed: a TUI session landing in "<cron-name> (cron)").
 * `origin` makes provenance explicit so each surface resumes only its
 * own conversations via a positive predicate.
 *
 * Origin vocabulary: socket | http | whatsapp | cron | event.
 *
 * Backfill of existing rows:
 *   - gateway-bound rows take their gateway_kind as origin (today only
 *     "whatsapp" exists).
 *   - silent-cron rows are tagged in metadata as {"source":"cron"}.
 *   - HTTP /events rows historically used an "Event: <kind>" title.
 *   - everything else is legacy native chat → "socket".
 */
export async function up(knex: Knex): Promise<void> {
  // Add with a default so the NOT NULL constraint is satisfiable on
  // existing rows; every code path sets origin explicitly, so the
  // default is only a migration-time backstop, not runtime behaviour.
  await knex.schema.alterTable("conversations", (t) => {
    t.text("origin").notNullable().defaultTo("socket");
    t.index(["principal_id", "origin"], "idx_conversations_principal_origin");
  });

  // Gateway-bound conversations: origin mirrors the gateway kind.
  await knex("conversations")
    .whereNotNull("gateway_kind")
    .update({
      origin: knex.ref("gateway_kind"),
    });

  // Silent-cron ephemeral conversations: tagged in metadata.
  await knex("conversations")
    .whereNull("gateway_kind")
    .where("metadata", "like", '%"source":"cron"%')
    .update({ origin: "cron" });

  // HTTP /events conversations: historically titled "Event: <kind>".
  await knex("conversations")
    .whereNull("gateway_kind")
    .where("origin", "socket")
    .where("title", "like", "Event: %")
    .update({ origin: "event" });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("conversations", (t) => {
    t.dropIndex(["principal_id", "origin"], "idx_conversations_principal_origin");
    t.dropColumn("origin");
  });
}
