import type { Knex } from "knex";

/**
 * v0.32.2: layer 2 of the agent-to-agent politeness-spiral defence.
 *
 * Adds per-conversation counter state for the inter-agent rate-limit:
 *   - `agent_replies_consecutive` — number of consecutive auto-replies
 *     the agent has sent to this peer since the last reset.
 *   - `agent_replies_last_reply_at` — ISO timestamp of the most recent
 *     auto-reply. Used together with `[gateways.whatsapp.inter_agent]
 *     cooldown_minutes` to lazy-reset the counter once enough idle
 *     time has passed.
 *
 * Both columns are conversation-scoped because the rate-limit is
 * per-conversation: the same peer can have multiple conversations
 * (general chat vs. task-focused, for example) and each gets its own
 * counter independently. Existing conversations get the int default
 * (0) and a NULL timestamp on application — equivalent to "no
 * inter-agent state yet", which is the right starting point.
 *
 * Layer 1 (the prompt rule, v0.32.1) shipped first; this migration
 * lands the persistent state layer 2 needs. The mechanical check
 * happens in the WhatsApp inbound router and the trigger-runner; see
 * `src/gateways/whatsapp/inter-agent-rate-limit.ts`.
 *
 * Persisting the counter rather than holding it in memory is
 * deliberate: a daemon restart mid-spiral would otherwise reset the
 * gate and let the loop resume — exactly the failure mode we observed
 * during the 2026-04-27 Zee↔Coop test where restarting Coop ended a
 * "[silence]" exchange the prompt rule alone hadn't stopped.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("conversations", (t) => {
    t.integer("agent_replies_consecutive").notNullable().defaultTo(0);
    t.text("agent_replies_last_reply_at"); // nullable — null means "never"
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("conversations", (t) => {
    t.dropColumn("agent_replies_consecutive");
    t.dropColumn("agent_replies_last_reply_at");
  });
}
