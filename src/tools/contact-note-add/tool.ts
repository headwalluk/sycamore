/**
 * `contact_note_add` — append-only contact bio mutation.
 *
 * Lets the agent record a single observation about a contact —
 * something the operator mentioned, or a useful piece of public
 * context — without giving it the ability to rewrite the bio
 * wholesale. Two design choices matter here:
 *
 * 1. **Append-only.** The tool finds (or creates) a `## Agent
 *    observations` section in the contact's `<slug>.md` and appends
 *    `- YYYY-MM-DD: <note>` to it. Operator-authored sections of the
 *    bio are never modified. CLAUDE.md §"Security and trust rules" #3
 *    bars LLM-driven mutations of trust data; the bio markdown isn't
 *    trust mapping, but it IS auto-injected context, so we cap the
 *    agent's reach to a clearly-fenced section that the operator can
 *    recognise and curate.
 *
 * 2. **NULLs the headline.** After writing, the tool sets
 *    `metadata.headline` and `metadata.headline_generated_at` to
 *    undefined (i.e. removes them from the JSON). The roster builder's
 *    JIT regen path picks this up on the next chat request and
 *    refreshes the one-line summary. Operator UX: "I told the agent
 *    something about Elliot, the next message it sees mentions Elliot
 *    in the roster with the updated context."
 *
 * The bio file is created if it doesn't yet exist (e.g. operator
 * created the contact via CLI but hasn't written a bio). In that
 * case the contact's `bio_path` is also set in the DB. Atomic write
 * via temp+rename so a crash mid-update can't leave a partial file.
 *
 * Identifier values (phone numbers, email, JIDs) deliberately don't
 * appear anywhere in the input or output schema — same posture as
 * the other contact tools. The agent works in slugs.
 *
 * See `safety.md` next to this file for the full operator-facing
 * use-it-for / don't-use-it-for breakdown.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Knex } from "knex";
import { atomicWriteFileSync } from "../../lib/atomic-write.js";
import { findContact } from "../../contacts/queries.js";
import { readRawContactMetadata } from "../../contacts/bio-loader.js";
import { localDateString } from "../../lib/local-time.js";
import { log } from "../../lib/log.js";
import type { AliasMap } from "../../providers/aliases.js";
import type { Tool, ToolContext, ToolResult } from "../types.js";

/** Heading text used to fence agent-authored content from operator-authored content. */
const AGENT_OBSERVATIONS_HEADING = "## Agent observations";

/** Hard cap on note length. Long enough for a useful observation, short enough to keep bios readable. */
const MAX_NOTE_LENGTH = 500;

export interface ContactNoteAddInput {
  slug: string;
  note: string;
}

export interface ContactNoteAddOutput {
  slug: string;
  bio_path: string;
  /** Always true on success — the note was appended. */
  appended: boolean;
}

export interface ContactNoteAddToolDeps {
  db: Knex;
  /** Absolute path to the address-book directory. */
  addressBookDir: string;
  /** Provider alias map. Stored for parity with other tools; not currently invoked from this handler. */
  aliases: AliasMap;
  /** Model alias for the future regen path. Stored for parity with other tools; not currently invoked from this handler. */
  regenModelAlias: string;
}

export function createContactNoteAddTool(
  deps: ContactNoteAddToolDeps,
): Tool<ContactNoteAddInput, ContactNoteAddOutput> {
  // Read-time validation: aliases / regenModelAlias aren't used inside
  // the handler today, but they're declared in the deps interface so
  // future enhancements (e.g. inline regeneration on write) can land
  // without a signature change to every caller in app.ts. Reference
  // them here so TypeScript's noUnusedParameters check stays clean if
  // the project ever flips that flag.
  void deps.aliases;
  void deps.regenModelAlias;

  return {
    name: "contact_note_add",
    description:
      "Append a single dated observation to a contact's bio markdown, under " +
      "an automatically-managed `## Agent observations` section. Operator-authored " +
      "sections of the bio are preserved verbatim. After appending, the cached " +
      "headline is cleared so the address-book roster regenerates on the next " +
      "request. Use this for casual biographical context the operator mentioned " +
      "or that you've verified from public sources — NOT for trust claims, " +
      "wholesale rewrites, or sensitive identifiers (phone, email, etc.). " +
      "See the tool's safety block.",
    input_schema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          description:
            "Contact slug (e.g. `elliot-cooke`). Use `contact_search` if you're not sure.",
        },
        note: {
          type: "string",
          description:
            "One-line observation to append. ≤500 characters. Will be prefixed " +
            "with today's local date (YYYY-MM-DD) when written.",
        },
      },
      required: ["slug", "note"],
    },
    category: "control",
    capability_tags: ["writes_filesystem", "trust_data_propose"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler"],
    timeout_seconds: 10,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return {
        name: this.name,
        description: this.description,
        input_schema: this.input_schema,
      };
    },

    async handler(
      input: ContactNoteAddInput,
      unusedContext: ToolContext,
    ): Promise<ToolResult<ContactNoteAddOutput>> {
      const slug = input.slug.trim();
      const note = input.note.trim();
      const fail = (code: string, message: string): ToolResult<ContactNoteAddOutput> => ({
        success: false,
        content: { slug, bio_path: "", appended: false },
        error: { code, message },
      });

      if (slug.length === 0) {
        return fail("missing_slug", "slug must be a non-empty string");
      }
      if (note.length === 0) {
        return fail("missing_note", "note must be a non-empty string");
      }
      if (note.length > MAX_NOTE_LENGTH) {
        return fail(
          "note_too_long",
          `note is ${note.length} characters; the maximum is ${MAX_NOTE_LENGTH}`,
        );
      }
      if (note.includes("\n")) {
        return fail(
          "note_multiline",
          "note must be a single line. For multiple observations, call the tool multiple times.",
        );
      }

      const contact = await findContact(deps.db, slug);
      if (!contact) {
        return fail("not_found", `no contact with slug or id "${slug}"`);
      }

      // Determine the bio file path. Use the existing bio_path if set;
      // otherwise default to <slug>.md. We also set bio_path on the
      // contact row so future read-side code (loadContactBio,
      // contact_show, the dream) finds the file.
      const bioFilename = contact.bio_path ?? `${contact.slug}.md`;
      const bioFullPath = join(deps.addressBookDir, bioFilename);

      const existing = existsSync(bioFullPath) ? readFileSync(bioFullPath, "utf-8") : "";
      // The local date, not UTC: a note added just after midnight in summer
      // belongs to the new day (M58).
      const today = localDateString(new Date());
      const entry = `- ${today}: ${note}`;
      const updated = appendAgentObservation(existing, entry);

      try {
        atomicWriteFileSync(bioFullPath, updated);
      } catch (err) {
        return fail(
          "write_failed",
          `could not write bio file: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // NULL the cached headline + generated_at, but preserve every
      // other metadata key (dob, future operator-authored fields).
      // Same write-path discipline as headline-sweep — never strip
      // unknown keys via `parseContactMetadata`.
      const rawMeta = readRawContactMetadata(contact.metadata);
      delete rawMeta.headline;
      delete rawMeta.headline_generated_at;

      const updateRow: Record<string, unknown> = {
        metadata: JSON.stringify(rawMeta),
        updated_at: new Date().toISOString(),
      };
      if (contact.bio_path === null) {
        updateRow.bio_path = bioFilename;
      }

      await deps.db("contacts").where("id", contact.id).update(updateRow);

      log.info("contact_note_add", {
        slug: contact.slug,
        note,
        bioPath: bioFilename,
      });

      return {
        success: true,
        content: { slug: contact.slug, bio_path: bioFilename, appended: true },
        side_effects: [
          { kind: "filesystem_write", detail: bioFullPath },
          { kind: "db_update", detail: `contacts.metadata for ${contact.slug}` },
        ],
      };
    },
  };
}

/**
 * Append `entry` to the `## Agent observations` section of `bio`,
 * creating the section if it doesn't yet exist. Returns the new bio
 * content with a single trailing newline.
 *
 * Three cases:
 *   - bio is empty (or missing): create a new file containing just
 *     the heading and the entry.
 *   - bio has the section: insert the entry at the end of the section
 *     (immediately before the next `## ` heading, or at end of file).
 *   - bio doesn't have the section: append heading + entry at end of
 *     file with a blank-line separator from prior content.
 */
export function appendAgentObservation(bio: string, entry: string): string {
  const trimmed = bio.replace(/\s+$/g, "");

  if (trimmed.length === 0) {
    return [AGENT_OBSERVATIONS_HEADING, "", entry, ""].join("\n");
  }

  const lines = trimmed.split("\n");
  const headingIdx = lines.findIndex((l) => l.trim() === AGENT_OBSERVATIONS_HEADING);

  if (headingIdx === -1) {
    return [trimmed, "", AGENT_OBSERVATIONS_HEADING, "", entry, ""].join("\n");
  }

  // Find the end of the section: the next `## ` heading after our
  // observations heading, or end-of-file. Insert the entry just before
  // that boundary so it lands inside the section, preserving any
  // pre-existing entries above it and any subsequent sections below.
  let endIdx = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  // Strip trailing blank lines from the section before inserting so we
  // don't accumulate empty padding across many appends.
  let insertIdx = endIdx;
  while (insertIdx > headingIdx + 1 && lines[insertIdx - 1].trim() === "") {
    insertIdx -= 1;
  }

  const newLines = [
    ...lines.slice(0, insertIdx),
    entry,
    ...(endIdx < lines.length ? [""] : []),
    ...lines.slice(endIdx),
  ];
  return newLines.join("\n") + "\n";
}
