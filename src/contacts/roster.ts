/**
 * Address-book roster system block.
 *
 * Renders the agent's lightweight awareness of "who is in the operator's
 * address book" — one line per contact, name + headline. Injected into
 * every Flow A request so when the operator says "send Elliot an
 * email" the agent already knows who Elliot is without having to call
 * a lookup tool.
 *
 * Two callers thread this in:
 *   - `src/chat/request-builder.ts` (CLI socket + Flow A trigger)
 *   - `src/scheduler/trigger-runner.ts` (scheduler-dispatched Flow A)
 *
 * Two read-time mechanisms keep the roster fresh:
 *   - The dream cycle's `regenerateStaleHeadlines` sweep handles bios
 *     edited via `$EDITOR` — operator runs `sycamore memory dream`
 *     when ready, headlines refresh.
 *   - The just-in-time path here regenerates synchronously when a
 *     contact's `metadata.headline` is NULL (i.e., an agent tool
 *     just mutated the bio and NULL'd the cached summary). The first
 *     chat request after the mutation pays the LLM cost; subsequent
 *     requests ride the cache. Parallel fanout caps total wait at
 *     the slowest single regen rather than the sum.
 *
 * Returns `null` when the roster would be empty (no eligible contacts,
 * or every eligible contact has a missing/non-bio headline). Caller
 * omits the system block entirely in that case.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { regenerateStaleHeadlines } from "./headline-sweep.js";
import { listContacts } from "./queries.js";
import { parseContactMetadata } from "./bio-loader.js";
import type { AliasMap } from "../providers/aliases.js";

export interface RosterBlockDeps {
  db: Knex;
  /** Absolute path to the address-book directory. */
  addressBookDir: string;
  /** Provider alias table — for the JIT regen path. */
  aliases: AliasMap;
  /**
   * Model alias to use for JIT regen. Conventionally the dream
   * config's `modelAlias` ("fast" by default), so the regen LLM
   * matches what the dream cycle would have used had it run first.
   */
  modelAlias: string;
  /**
   * Principal whose contact gets excluded from the roster. The
   * principal's bio is already injected via the existing
   * `buildContactBioBlock` system block, so listing them in the
   * roster too would duplicate context. Pass `null` to include
   * everyone (e.g. a system-level dispatch with no current principal).
   */
  currentPrincipalId: string | null;
}

/**
 * Build the roster system block. Returns the block text, or null when
 * empty.
 */
export async function buildAddressBookRosterBlock(deps: RosterBlockDeps): Promise<string | null> {
  const allContacts = await listContacts(deps.db);

  // Exclude the principal whose bio block is already in context.
  // Both sides being null shouldn't trigger exclusion: that would
  // happen on a system-level dispatch with no current principal,
  // and the desired behaviour there is to include every contact.
  // Only exclude when both are non-null AND match.
  const candidates =
    deps.currentPrincipalId === null
      ? allContacts
      : allContacts.filter((c) => c.principal_id !== deps.currentPrincipalId);
  if (candidates.length === 0) return null;

  // JIT regen: any candidate with a bio_path but no headline gets a
  // synchronous summary call. Drives the "operator's agent updated
  // the bio just now, the next message has a fresh headline" UX.
  const needsJit = candidates.filter((c) => {
    if (!c.bio_path) return false;
    const meta = parseContactMetadata(c.metadata);
    return !meta.headline;
  });
  if (needsJit.length > 0) {
    log.debug("roster: JIT-regenerating headlines for NULL'd contacts", {
      count: needsJit.length,
      slugs: needsJit.map((c) => c.slug),
    });
    try {
      // The sweep helper already does its own per-contact error
      // handling, so a fanout failure won't bubble. We re-list after
      // so we read the freshly-persisted headlines rather than the
      // stale rows we already loaded above.
      await regenerateStaleHeadlines({
        db: deps.db,
        aliases: deps.aliases,
        modelAlias: deps.modelAlias,
        addressBookDir: deps.addressBookDir,
      });
    } catch (err) {
      // Sweep-level structural error (DB down, etc.). Log and fall
      // through with whatever headlines we already have.
      log.warn("roster: JIT regen sweep failed; rendering with stale headlines", {
        error: err,
      });
    }
  }

  // Re-load contacts so we pick up any headlines the JIT regen wrote.
  // Cheap query (a few tens of rows at most), and skipping it would
  // mean the operator-visible "I just added Elliot" UX needs an extra
  // round-trip to materialise.
  const refreshed = await listContacts(deps.db);
  const refreshedById = new Map(refreshed.map((c) => [c.id, c]));

  const lines: string[] = [];
  for (const c of candidates) {
    const fresh = refreshedById.get(c.id) ?? c;
    const meta = parseContactMetadata(fresh.metadata);
    if (!meta.headline) continue;
    lines.push(`- ${meta.headline}`);
  }
  if (lines.length === 0) return null;

  return [
    "## People in your address book",
    "",
    "These are people the operator has added to your address book. " +
      "They may come up in conversation; you can refer to them by name. " +
      "For richer detail, call the `contact_show` tool.",
    "",
    ...lines,
  ].join("\n");
}
