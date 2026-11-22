/**
 * Self-contact invariant helper.
 *
 * Every principal in Sycamore has exactly one paired contact via
 * `contacts.principal_id`. The operator (Paul) exists as both a
 * principal (for authentication) and a contact (for the per-contact
 * short-term memory keying introduced in M27). External peers (Dave
 * messaging Paul's Sycamore over WhatsApp) exist as contacts without
 * a linked principal.
 *
 * The invariant lets short-term memory key on one concept, the contact,
 * whether the conversation comes from an authenticated principal or from
 * the address book.
 */

import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { generateUniqueSlug } from "./slugify.js";
import { findContactByPrincipal, type ContactRow } from "./queries.js";

/**
 * Ensure the given principal has a paired self-contact row. Idempotent:
 * returns the existing self-contact when one is already present;
 * otherwise inserts one with `principal_id` linked and returns the new
 * row. Does not write a bio file — that's the caller's choice where it
 * applies (the CLI principal-create path writes one for operator
 * ergonomics; the dev-bootstrap and migration paths skip it since
 * `loadContactBio` tolerates a missing file).
 *
 * The `db` parameter accepts either the top-level Knex instance or a
 * transaction handle — calls within a transaction (e.g. the admin CLI
 * `principal create` path) stay atomic with the principal insert.
 */
export async function ensureSelfContact(
  db: Knex,
  principal: { id: string; display_name: string },
): Promise<ContactRow> {
  const existing = await findContactByPrincipal(db, principal.id);
  if (existing) return existing;

  const slug = await generateUniqueSlug(db, principal.display_name);
  const contactId = randomUUID();
  const now = new Date().toISOString();
  const bioPath = `${slug}.md`;

  await db("contacts").insert({
    id: contactId,
    display_name: principal.display_name,
    slug,
    principal_id: principal.id,
    bio_path: bioPath,
    notes: null,
    created_at: now,
    updated_at: now,
    metadata: "{}",
  });

  log.info("self-contact created", {
    contactId,
    principalId: principal.id,
    slug,
  });

  return {
    id: contactId,
    display_name: principal.display_name,
    slug,
    principal_id: principal.id,
    bio_path: bioPath,
    notes: null,
    created_at: now,
    updated_at: now,
    metadata: "{}",
  };
}
