import type { Knex } from "knex";

/**
 * M27.2: denormalise the conversation's contact onto the row.
 *
 * Every conversation has one "contact on the other end" — the CLI
 * operator's self-contact for native conversations, or the resolved
 * address-book contact for gateway conversations. Per-contact
 * short-term memory (M27.6) keys on this, so the assembler and
 * consolidator don't re-walk the join on every request.
 *
 * Backfill resolves the contact from existing signals:
 *   - Gateway conversations: contact_identifiers match on
 *     (kind=gateway_kind, value=gateway_peer_id, gateway_allowed=1)
 *     → contact_id. Same logic as resolveByIdentifier() at runtime.
 *   - Native conversations: the self-contact paired with the
 *     owning principal. M27.1's migration guarantees every
 *     principal has a self-contact by this point, so this lookup
 *     always returns a row.
 *
 * Column starts nullable. M27.3 wires population at conversation
 * creation time. The column flips to NOT NULL in a future migration
 * once we've verified no NULLs slip through.
 */
export async function up(knex: Knex): Promise<void> {
  // Deliberately no `.references("id").inTable("contacts")` here.
  //
  // Knex's SQLite dialect implements `alterTable` with a foreign-key
  // reference by recreating the whole table (create temp, copy data,
  // drop old, rename) so the FK constraint can be declared. On a
  // populated DB that fails at the DROP step: SQLite's DROP TABLE
  // implicitly DELETEs rows, and `turns.conversation_id` has a FK
  // back into `conversations`, so the delete is rejected by foreign-
  // key enforcement. The pragma that would disable FK enforcement is
  // a no-op inside a transaction, and Knex migrations run in one.
  //
  // We keep the column as a plain TEXT reference. `contacts.id` is a
  // TEXT primary key, so the types match; enforcement happens at the
  // app layer (resolveContactForConversation + the creation paths
  // that populate this column from known contacts). Postgres and
  // MariaDB would have no trouble with the FK, but we stay portable
  // by using the same shape everywhere rather than branching.
  await knex.schema.alterTable("conversations", (t) => {
    t.text("contact_id");
    t.index("contact_id", "idx_conversations_contact_id");
  });

  // ── Backfill: gateway conversations ──────────────────────────────
  // SQL-level join resolves kind + peer → contact id in one pass.
  // gateway_allowed = 1 is the runtime eligibility gate; identifiers
  // without it shouldn't have produced conversations in the first
  // place (inbound router drops unresolved peers), but the predicate
  // is here so the backfill stays consistent with runtime semantics.
  const gatewayConversations = (await knex("conversations")
    .whereNotNull("gateway_kind")
    .whereNotNull("gateway_peer_id")
    .whereNull("contact_id")
    .select("id", "gateway_kind", "gateway_peer_id")) as {
    id: string;
    gateway_kind: string;
    gateway_peer_id: string;
  }[];

  for (const conv of gatewayConversations) {
    const identifier = await knex("contact_identifiers")
      .where("kind", conv.gateway_kind)
      .where("value", conv.gateway_peer_id)
      .where("gateway_allowed", 1)
      .first();

    if (!identifier) {
      // No resolving identifier. Leave contact_id NULL so runtime
      // logic can handle the legacy case rather than the migration
      // failing. M27.3's conversation-creation path rejects
      // unresolved peers at ingress, so new rows won't have this
      // problem.
      continue;
    }

    await knex("conversations")
      .where("id", conv.id)
      .update({ contact_id: identifier.contact_id as string });
  }

  // ── Backfill: native conversations ───────────────────────────────
  // Principal self-contact is guaranteed by M27.1's migration.
  // A missing match here means someone unlinked the self-contact
  // between migrations — unlikely, but we log and skip rather than
  // fail.
  const nativeConversations = (await knex("conversations")
    .whereNull("gateway_kind")
    .whereNull("contact_id")
    .select("id", "principal_id")) as {
    id: string;
    principal_id: string;
  }[];

  for (const conv of nativeConversations) {
    const contact = await knex("contacts").where("principal_id", conv.principal_id).first();

    if (!contact) continue;

    await knex("conversations")
      .where("id", conv.id)
      .update({ contact_id: contact.id as string });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("conversations", (t) => {
    t.dropIndex("contact_id", "idx_conversations_contact_id");
    t.dropColumn("contact_id");
  });
}
