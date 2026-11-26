/**
 * `contact_show` — read-only deep-dive on one contact.
 *
 * Returns the full structured record for a contact identified by slug:
 * display name, headline, identifier kinds (no values), DOB, whether
 * a principal is linked, and the raw bio markdown if one's on disk.
 *
 * Identifier values (phone, email) are deliberately omitted — the
 * agent works in terms of slugs / contact_ids, and any send tool that
 * needs an identifier value resolves it server-side. Same posture as `contact_search`. Keeps PII out
 * of LLM context.
 *
 * The bio markdown does land in context, including any operator-added
 * sections and the agent's own append-only "Agent observations" notes
 * (added via `contact_note_add`). That's intentional: the bio is
 * already auto-injected into Flow A requests via
 * `buildContactBioBlock` for the principal, and via the roster block
 * for non-principals — `contact_show` just makes it explicitly
 * fetchable for any contact at any time.
 */

import type { Knex } from "knex";
import { findContactWithIdentifiers } from "../contacts/queries.js";
import { loadContactBio, parseContactMetadata } from "../contacts/bio-loader.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

export interface ContactShowInput {
  /** Either the contact's slug or its UUID. */
  slug: string;
}

export interface ContactShowOutput {
  slug: string;
  display_name: string;
  headline: string | null;
  identifier_kinds: string[];
  has_bio: boolean;
  bio: string | null;
  dob: string | null;
  principal_linked: boolean;
}

export interface ContactShowToolDeps {
  db: Knex;
  /** Absolute path to the address-book directory (for bio file reads). */
  addressBookDir: string;
}

export function createContactShowTool(
  deps: ContactShowToolDeps,
): Tool<ContactShowInput, ContactShowOutput> {
  return {
    name: "contact_show",
    description:
      "Look up a single contact in the operator's address book by slug or UUID. " +
      "Returns display name, headline, biography markdown, date of birth, " +
      "whether a principal is linked, and which identifier kinds are on file " +
      "(no values — phone numbers and email addresses are intentionally " +
      "withheld; use slug-based send tools to actually contact someone). " +
      "Read-only.",
    input_schema: {
      type: "object",
      properties: {
        slug: {
          type: "string",
          description: "The contact's slug (e.g. `elliot-cooke`) or its UUID.",
        },
      },
      required: ["slug"],
    },
    category: "introspection",
    capability_tags: ["trust_data_read"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler"],
    timeout_seconds: 10,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: true,

    toCanonicalSchema() {
      return {
        name: this.name,
        description: this.description,
        input_schema: this.input_schema,
      };
    },

    async handler(
      input: ContactShowInput,
      unusedContext: ToolContext,
    ): Promise<ToolResult<ContactShowOutput>> {
      const slug = input.slug.trim();
      if (slug.length === 0) {
        return {
          success: false,
          content: {
            slug: "",
            display_name: "",
            headline: null,
            identifier_kinds: [],
            has_bio: false,
            bio: null,
            dob: null,
            principal_linked: false,
          },
          error: { code: "missing_slug", message: "slug must be a non-empty string" },
        };
      }

      const contact = await findContactWithIdentifiers(deps.db, slug);
      if (!contact) {
        return {
          success: false,
          content: {
            slug,
            display_name: "",
            headline: null,
            identifier_kinds: [],
            has_bio: false,
            bio: null,
            dob: null,
            principal_linked: false,
          },
          error: {
            code: "not_found",
            message: `No contact with slug or id "${slug}". Try \`contact_search\`.`,
          },
        };
      }

      const meta = parseContactMetadata(contact.metadata);
      const bio = await loadContactBio(deps.addressBookDir, contact.bio_path);
      const kinds = [...new Set(contact.identifiers.map((i) => i.kind))].sort();

      return {
        success: true,
        content: {
          slug: contact.slug,
          display_name: contact.display_name,
          headline: meta.headline ?? null,
          identifier_kinds: kinds,
          has_bio: contact.bio_path !== null,
          bio,
          dob: meta.dob ?? null,
          principal_linked: contact.principal_id !== null,
        },
      };
    },
  };
}
