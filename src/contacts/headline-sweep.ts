/**
 * Address-book headline maintenance.
 *
 * Sweeps through contacts and regenerates `metadata.headline` for
 * those whose bio file is newer than the cached `headline_generated_at`,
 * or whose headline is missing entirely (e.g. agent tool NULL'd it
 * after a bio mutation, or this is the first run after the schema
 * was introduced).
 *
 * Two callers:
 *   - The dream cycle (`runDream` in `src/memory/dream-executor.ts`).
 *     Runs once a day on the timer; nothing time-sensitive about the
 *     sweep, so parallel-fans-out and lets the provider's rate-limiter
 *     pace itself.
 *   - The roster builder's just-in-time path
 *     (`src/contacts/roster.ts`). Picks up NULL headlines on the next
 *     chat request, gives the operator the "I added Elliot just now,
 *     Zee should know about him" UX without waiting for the next
 *     dream tick.
 *
 * Per-contact failures log and continue. One stuck LLM call shouldn't
 * tank the rest of the sweep, and a missing/malformed bio shouldn't
 * produce a noisy crash mid-dream.
 *
 * `metadata.headline_generated_at` stores the *bio file's mtime at
 * generation time*, not "right now". That way a dream that runs again
 * without the bio changing skips the contact rather than regenerating
 * an identical headline. The mtime-vs-now distinction matters when
 * operator workflows trigger several dreams in a row — e.g. after
 * batch-importing contacts via the openclaw migration script.
 */

import type { Knex } from "knex";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../lib/log.js";
import { generateContactHeadline, type HeadlineGeneratorDeps } from "./headline-generator.js";
import { loadContactBio, parseContactMetadata, readRawContactMetadata } from "./bio-loader.js";
import { listContacts, type ContactRow } from "./queries.js";

export interface HeadlineSweepDeps extends HeadlineGeneratorDeps {
  db: Knex;
  /** Absolute path to the address-book root (`<sycamore>/address-book`). */
  addressBookDir: string;
}

export interface HeadlineSweepResult {
  /** Number of contacts considered. */
  considered: number;
  /** Slugs whose headlines were regenerated successfully. */
  regenerated: string[];
  /** Slugs that were skipped (no bio file, or mtime not newer than cache). */
  skipped: string[];
  /** Slugs whose regeneration failed (LLM error, malformed bio). */
  failed: string[];
}

/**
 * Sweep all contacts and regenerate headlines wherever the bio is
 * newer (or missing) compared to the cached `headline_generated_at`.
 *
 * Returns a structured result so callers can include it in their own
 * summary output (the dream's log line, a future admin-CLI summary,
 * etc.). Errors are caught per-contact and surfaced in `failed`.
 */
export async function regenerateStaleHeadlines(
  deps: HeadlineSweepDeps,
): Promise<HeadlineSweepResult> {
  const contacts = await listContacts(deps.db);
  const tasks = contacts.map((contact) => regenerateOne(deps, contact));
  const results = await Promise.all(tasks);

  const out: HeadlineSweepResult = {
    considered: contacts.length,
    regenerated: [],
    skipped: [],
    failed: [],
  };

  for (const r of results) {
    if (r.outcome === "regenerated") out.regenerated.push(r.slug);
    else if (r.outcome === "skipped") out.skipped.push(r.slug);
    else out.failed.push(r.slug);
  }

  return out;
}

interface PerContactResult {
  slug: string;
  outcome: "regenerated" | "skipped" | "failed";
}

async function regenerateOne(
  deps: HeadlineSweepDeps,
  contact: ContactRow,
): Promise<PerContactResult> {
  const slug = contact.slug;

  // Without a bio file there's nothing to summarise. The contact
  // still appears in the address book, but the roster excludes them
  // until the operator (or the agent) writes a bio.
  if (!contact.bio_path) {
    return { slug, outcome: "skipped" };
  }

  const bioFullPath = join(deps.addressBookDir, contact.bio_path);
  let bioMtimeMs: number;
  try {
    const stats = await stat(bioFullPath);
    bioMtimeMs = stats.mtimeMs;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // Bio_path is set in the DB but the file's gone. Most common
      // cause: operator deleted the file by hand, or the contact was
      // created by an older code path that set bio_path without ever
      // writing the file. Self-heal: NULL bio_path on the row so the
      // next sweep doesn't re-warn, and downstream readers
      // (`loadContactBio`, `contact_show`) see "no bio" cleanly.
      // `contact_note_add` will reset bio_path on the next mutation
      // if the agent decides to record an observation, so this isn't
      // a permanent loss of the file association.
      log.info("headline-sweep: bio file missing — clearing contact.bio_path", {
        slug,
        bioPath: bioFullPath,
      });
      try {
        await deps.db("contacts").where("id", contact.id).update({
          bio_path: null,
          updated_at: new Date().toISOString(),
        });
      } catch (updateErr) {
        log.warn("headline-sweep: failed to clear stale bio_path", {
          slug,
          error: updateErr instanceof Error ? updateErr.message : String(updateErr),
        });
      }
      return { slug, outcome: "skipped" };
    }
    // Some other error (permission, EIO, etc.) — log a warning so the
    // operator can investigate, but don't NULL bio_path because the
    // file may still be there.
    log.warn("headline-sweep: bio file unreadable for contact", {
      slug,
      bioPath: bioFullPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return { slug, outcome: "skipped" };
  }

  const metadata = parseContactMetadata(contact.metadata);
  const generatedAt = metadata.headline_generated_at
    ? Date.parse(metadata.headline_generated_at)
    : null;

  // Skip when the cached headline was generated from a bio mtime that
  // matches (or is newer than) the current file mtime. The first
  // condition handles the "no headline yet" case; the second handles
  // "bio hasn't changed since last sweep".
  const stale =
    !metadata.headline ||
    generatedAt === null ||
    Number.isNaN(generatedAt) ||
    bioMtimeMs > generatedAt;
  if (!stale) {
    return { slug, outcome: "skipped" };
  }

  const bio = await loadContactBio(deps.addressBookDir, contact.bio_path);
  if (!bio) {
    // File exists per stat() but loadContactBio refuses it — empty
    // file or read error. Skip rather than feeding the model a blank.
    log.debug("headline-sweep: bio empty or unreadable", { slug });
    return { slug, outcome: "skipped" };
  }

  let headline: string;
  try {
    headline = await generateContactHeadline(
      { aliases: deps.aliases, modelAlias: deps.modelAlias },
      { displayName: contact.display_name, bio },
    );
  } catch (err) {
    log.warn("headline-sweep: generation failed for contact", {
      slug,
      error: err instanceof Error ? err.message : String(err),
    });
    return { slug, outcome: "failed" };
  }

  // Persist: merge the new headline + generated_at timestamp into the
  // existing metadata JSON, preserving every other key (dob, future
  // fields, operator-authored extras the read-side parser doesn't yet
  // surface). Read against the *raw* JSON rather than the typed
  // `parseContactMetadata` output — the latter intentionally drops
  // unknown fields for read-side type safety, but on the write path
  // we must not strip operator-set keys we don't yet recognise.
  // Use the bio file's mtime as the timestamp — that's what the next
  // sweep will compare against.
  const updatedMetadata: Record<string, unknown> = {
    ...readRawContactMetadata(contact.metadata),
    headline,
    headline_generated_at: new Date(bioMtimeMs).toISOString(),
  };

  await deps
    .db("contacts")
    .where("id", contact.id)
    .update({
      metadata: JSON.stringify(updatedMetadata),
      updated_at: new Date().toISOString(),
    });

  log.debug("headline-sweep: regenerated", { slug, headline });
  return { slug, outcome: "regenerated" };
}
