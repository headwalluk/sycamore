import type { Knex } from "knex";

/**
 * M14.6.9: per-cron `delivery_mode` flag on `cron_jobs`.
 *
 *   - "auto"   (default): the WhatsApp bridge auto-forwards the
 *               cron-fired turn's assistant text to the operator.
 *               Right shape for crons whose reply IS the deliverable
 *               ("tell me a joke at 6am").
 *   - "silent":           the bridge skips its auto-forward. The
 *               cron's tool calls are the deliverable; the assistant
 *               text becomes internal scratchpad. Right shape for
 *               crons that produce a side effect (mail_send,
 *               file_write, conditional `whatsapp_send` only when
 *               there is something worth surfacing).
 *
 * Existing rows default to "auto" so behaviour is unchanged for any
 * cron created before this migration ran.
 *
 * The flag is applied at firing time by embedding it in the
 * CronTrigger payload, then consulted by the WhatsApp bridge's
 * `onTurnEnd` via the trigger_queue row's `resulting_turn_id`. No
 * conversation-state mutation is required.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("cron_jobs", (t) => {
    t.text("delivery_mode").notNullable().defaultTo("auto");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("cron_jobs", (t) => {
    t.dropColumn("delivery_mode");
  });
}
