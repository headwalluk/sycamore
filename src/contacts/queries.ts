/**
 * Contact resolution queries.
 *
 * Pure query functions for looking up contacts and identifiers.
 * Used by the admin CLI, gateway resolution, and socket auth.
 */

import type { Knex } from "knex";

// ── Row types ────────────────────────────────────────────────────

export interface ContactRow {
  id: string;
  display_name: string;
  slug: string;
  principal_id: string | null;
  bio_path: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  metadata: string;
}

export interface ContactIdentifierRow {
  id: string;
  contact_id: string;
  kind: string;
  value: string;
  label: string | null;
  is_primary: number;
  gateway_allowed: number;
  verified: number;
  created_at: string;
}

/** Contact with its identifiers joined. */
export interface ContactWithIdentifiers extends ContactRow {
  identifiers: ContactIdentifierRow[];
}

// ── Queries ──────────────────────────────────────────────────────

/**
 * Find a contact by ID or slug. Returns null if not found.
 */
export async function findContact(db: Knex, idOrSlug: string): Promise<ContactRow | null> {
  const row = await db("contacts").where("id", idOrSlug).orWhere("slug", idOrSlug).first();
  return row ?? null;
}

/**
 * Find a contact with all its identifiers.
 */
export async function findContactWithIdentifiers(
  db: Knex,
  idOrSlug: string,
): Promise<ContactWithIdentifiers | null> {
  const contact = await findContact(db, idOrSlug);
  if (!contact) return null;

  const identifiers = (await db("contact_identifiers")
    .where("contact_id", contact.id)
    .orderBy("kind")
    .orderBy("is_primary", "desc")) as ContactIdentifierRow[];

  return { ...contact, identifiers };
}

/**
 * List all contacts, ordered by display name.
 */
export async function listContacts(db: Knex): Promise<ContactRow[]> {
  return db("contacts").orderBy("display_name", "asc") as Promise<ContactRow[]>;
}

/**
 * List all contacts with identifier counts (for the CLI list view).
 */
export async function listContactsWithCounts(
  db: Knex,
): Promise<(ContactRow & { identifier_count: number })[]> {
  const contacts = await listContacts(db);
  const counts = (await db("contact_identifiers")
    .select("contact_id")
    .count("* as count")
    .groupBy("contact_id")) as { contact_id: string; count: number }[];

  const countMap = new Map(counts.map((c) => [c.contact_id, Number(c.count)]));

  return contacts.map((c) => ({
    ...c,
    identifier_count: countMap.get(c.id) ?? 0,
  }));
}

/**
 * Resolve an inbound identifier to a contact.
 * Used by inbound surfaces (the socket's posix_login check) to map a raw identifier
 * to a contact. Only matches identifiers with gateway_allowed = 1.
 *
 * Returns the contact and the matched identifier, or null.
 */
export async function resolveByIdentifier(
  db: Knex,
  kind: string,
  value: string,
): Promise<{ contact: ContactRow; identifier: ContactIdentifierRow } | null> {
  const identifier = (await db("contact_identifiers")
    .where("kind", kind)
    .where("value", value)
    .where("gateway_allowed", 1)
    .first()) as ContactIdentifierRow | undefined;

  if (!identifier) return null;

  const contact = (await db("contacts").where("id", identifier.contact_id).first()) as
    ContactRow | undefined;

  if (!contact) return null;

  return { contact, identifier };
}

/**
 * Inbound trust tier for a gateway peer (M38).
 *
 * Inbound authorization is governed by **principal-linkage**, not the
 * `gateway_allowed` flag (which remains the *outbound* send allowlist).
 *
 * - `unknown`  — no contact matches the identifier. Caller drops silently.
 * - `unlinked` — a known contact, but with no `principal_id`. Caller
 *                refuses politely; no LLM turn, no conversation.
 * - `linked`   — contact linked to a principal. Caller proceeds and owns
 *                the conversation under that principal.
 */
export type InboundTrustTier =
  | { tier: "unknown" }
  | { tier: "unlinked"; contact: ContactRow; identifier: ContactIdentifierRow }
  | { tier: "linked"; contact: ContactRow; identifier: ContactIdentifierRow; principalId: string };

/**
 * Resolve an inbound gateway identifier to a trust tier (M38).
 *
 * Unlike {@link resolveByIdentifier}, this does NOT filter on
 * `gateway_allowed` — that flag is the outbound send gate, whereas
 * inbound trust is decided by whether the resolved contact is linked to
 * a principal. Resolving regardless of the flag is what lets the caller
 * tell an unknown sender (silent drop) from a known-but-unlinked contact
 * (polite refusal).
 */
export async function resolveInboundTrust(
  db: Knex,
  kind: string,
  value: string,
): Promise<InboundTrustTier> {
  const identifier = (await db("contact_identifiers")
    .where("kind", kind)
    .where("value", value)
    .first()) as ContactIdentifierRow | undefined;

  if (!identifier) return { tier: "unknown" };

  const contact = (await db("contacts").where("id", identifier.contact_id).first()) as
    ContactRow | undefined;

  if (!contact) return { tier: "unknown" };

  if (!contact.principal_id) return { tier: "unlinked", contact, identifier };

  return { tier: "linked", contact, identifier, principalId: contact.principal_id };
}

/**
 * Find identifiers for a contact, optionally filtered by kind.
 */
export async function findIdentifiers(
  db: Knex,
  contactId: string,
  kind?: string,
): Promise<ContactIdentifierRow[]> {
  let query = db("contact_identifiers").where("contact_id", contactId);
  if (kind) {
    query = query.where("kind", kind);
  }
  return query.orderBy("kind").orderBy("is_primary", "desc") as Promise<ContactIdentifierRow[]>;
}

/**
 * Find a contact by its linked principal ID.
 */
export async function findContactByPrincipal(
  db: Knex,
  principalId: string,
): Promise<ContactRow | null> {
  const row = await db("contacts").where("principal_id", principalId).first();
  return row ?? null;
}

/**
 * Resolve the contact that represents "who's on the other end" for a
 * new conversation — M27.3.
 *
 * - Gateway conversations key on the inbound peer identifier: same
 *   lookup as `resolveByIdentifier`, then returned as a contact.
 * - Native conversations (CLI / socket, HTTP chat, event-driven) key
 *   on the principal's paired self-contact, guaranteed by the M27.1
 *   invariant.
 *
 * Returns null when no contact is found. Callers decide whether that's
 * expected (test fixtures without self-contacts, legacy conversations
 * during rollout) or a hard error (gateway inbound with
 * `gateway_allowed = 0`, which shouldn't make it this far anyway).
 */
export async function resolveContactForConversation(
  db: Knex,
  source:
    | { kind: "gateway"; gatewayKind: string; gatewayPeerId: string }
    | { kind: "native"; principalId: string },
): Promise<ContactRow | null> {
  if (source.kind === "gateway") {
    const resolved = await resolveByIdentifier(db, source.gatewayKind, source.gatewayPeerId);
    return resolved?.contact ?? null;
  }
  return findContactByPrincipal(db, source.principalId);
}
