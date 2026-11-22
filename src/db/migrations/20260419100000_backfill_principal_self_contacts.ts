import { randomUUID } from "node:crypto";
import type { Knex } from "knex";

/**
 * M27.1 self-contact invariant: every principal has exactly one paired
 * contact via `contacts.principal_id`. This migration backfills a
 * self-contact for every principal that lacks one, and adds a portable
 * unique index to prevent two contacts ever linking to the same
 * principal going forward.
 *
 * Portability: a plain UNIQUE index on `principal_id` allows contacts
 * with `principal_id = NULL` to coexist (SQLite, Postgres, MariaDB all
 * treat NULLs as distinct in unique indexes per ANSI SQL). No partial
 * index required.
 */

// Slug derivation duplicated from src/contacts/slugify.ts. Migrations
// are frozen in time with the database schema; importing live app code
// would let a future slugify refactor change how already-applied
// migrations behave. Small, stable function — worth the duplication.
function toBaseSlug(displayName: string): string {
  return displayName
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function generateUniqueSlug(knex: Knex, displayName: string): Promise<string> {
  const base = toBaseSlug(displayName);
  if (base.length === 0) {
    throw new Error(`Cannot generate slug from principal display name: "${displayName}"`);
  }

  const baseTaken = await knex("contacts").where("slug", base).first();
  if (!baseTaken) return base;

  let suffix = 2;
  for (;;) {
    const candidate = `${base}-${suffix}`;
    const taken = await knex("contacts").where("slug", candidate).first();
    if (!taken) return candidate;
    suffix++;
  }
}

export async function up(knex: Knex): Promise<void> {
  // Fail-fast sanity check: no principal_id should appear more than
  // once in contacts. If it does, the pre-migration state is already
  // inconsistent and hiding it behind a UNIQUE index would only
  // postpone the pain.
  const duplicates = (await knex("contacts")
    .whereNotNull("principal_id")
    .select("principal_id")
    .count("* as count")
    .groupBy("principal_id")
    .having(knex.raw("count(*) > 1"))) as { principal_id: string; count: number }[];

  if (duplicates.length > 0) {
    const details = duplicates
      .map((d) => `  - principal_id=${d.principal_id} is linked by ${d.count} contacts`)
      .join("\n");
    throw new Error(
      `Cannot enforce self-contact invariant: multiple contacts share the same principal:\n${details}\n\n` +
        `Unlink or merge the extras (e.g. sycamore contact unlink-principal <slug>) before re-running migrations.`,
    );
  }

  // Backfill: one self-contact per principal that doesn't already have one.
  const principalsMissingContact = (await knex("principals")
    .leftJoin("contacts", "contacts.principal_id", "principals.id")
    .whereNull("contacts.id")
    .select("principals.id as id", "principals.display_name as display_name")) as {
    id: string;
    display_name: string;
  }[];

  for (const p of principalsMissingContact) {
    const slug = await generateUniqueSlug(knex, p.display_name);
    const contactId = randomUUID();
    const now = new Date().toISOString();
    await knex("contacts").insert({
      id: contactId,
      display_name: p.display_name,
      slug,
      principal_id: p.id,
      bio_path: `${slug}.md`,
      notes: null,
      created_at: now,
      updated_at: now,
      metadata: "{}",
    });
  }

  await knex.schema.alterTable("contacts", (t) => {
    t.unique(["principal_id"], { indexName: "contacts_principal_id_unique" });
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("contacts", (t) => {
    t.dropUnique(["principal_id"], "contacts_principal_id_unique");
  });
  // Deliberately do NOT delete backfilled self-contacts on rollback.
  // An operator may have edited the bio or added identifiers since
  // backfill; losing that work on `migrate:rollback` is worse than
  // leaving orphan self-contacts behind.
}
