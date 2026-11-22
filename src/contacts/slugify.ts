/**
 * Slug generation for contacts.
 *
 * Converts a display name into a kebab-case slug suitable for use
 * as a unique identifier and bio filename. Collision-safe via a
 * numeric suffix when the base slug already exists in the DB.
 */

import type { Knex } from "knex";

/**
 * Convert a display name to a base slug.
 *
 * Rules:
 * - Lowercase
 * - Replace whitespace runs with a single hyphen
 * - Strip characters that aren't alphanumeric, hyphen, or underscore
 * - Trim leading/trailing hyphens
 * - Collapse multiple hyphens
 *
 * Examples:
 *   "Paul Faulkner"         → "paul-faulkner"
 *   "Mum"                   → "mum"
 *   "Dave (client at Acme)" → "dave-client-at-acme"
 *   "  Spaced  Out  "       → "spaced-out"
 */
export function toBaseSlug(displayName: string): string {
  return displayName
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Generate a unique slug for a contact, appending a numeric suffix
 * if the base slug is already taken.
 *
 * Returns "paul-faulkner" if available, otherwise "paul-faulkner-2",
 * "paul-faulkner-3", etc.
 */
export async function generateUniqueSlug(db: Knex, displayName: string): Promise<string> {
  const base = toBaseSlug(displayName);

  if (base.length === 0) {
    throw new Error(`Cannot generate slug from display name: "${displayName}"`);
  }

  // Check if the base slug is available.
  const existing = await db("contacts").where("slug", base).first();
  if (!existing) return base;

  // Find the next available suffix.
  let suffix = 2;
  while (true) {
    const candidate = `${base}-${suffix}`;
    const taken = await db("contacts").where("slug", candidate).first();
    if (!taken) return candidate;
    suffix++;
  }
}
