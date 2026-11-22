import type { Knex } from "knex";

/**
 * Adds `gateway_kind` and `gateway_peer_id` to `conversations`.
 *
 * Conversations reached over an external transport (WhatsApp, Signal,
 * mail, ...) are annotated here. `gateway_kind` names the transport
 * (matches the `contact_identifiers.kind` value, e.g. `"whatsapp"`);
 * `gateway_peer_id` is the remote peer identifier on that transport
 * (for WhatsApp: the bare JID like `"447712345670@s.whatsapp.net"`).
 *
 * Native chat conversations leave both columns NULL. The composite
 * index supports the inbound-resolution lookup: given a kind + peer,
 * is there already a conversation for this peer on this gateway?
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable("conversations", (t) => {
    t.text("gateway_kind");
    t.text("gateway_peer_id");
    t.index(["gateway_kind", "gateway_peer_id"], "idx_conversations_gateway");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("conversations", (t) => {
    t.dropIndex(["gateway_kind", "gateway_peer_id"], "idx_conversations_gateway");
    t.dropColumn("gateway_kind");
    t.dropColumn("gateway_peer_id");
  });
}
