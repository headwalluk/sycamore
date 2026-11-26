/**
 * `contact_search` — read-only address-book lookup.
 *
 * Returns a list of contacts matching an optional name fragment, with
 * just enough metadata for the agent to decide whether to follow up
 * with `contact_show` for a richer view: slug, display name, headline,
 * which identifier kinds are on file (no values), and whether a bio
 * file exists.
 *
 * Deliberately does NOT return identifier values (phone, email, JID).
 * The agent works with slugs/contact_ids; identifier-resolving tools
 * look up the value server-side. Keeps phone numbers + email addresses out of LLM
 * context entirely.
 *
 * Used to disambiguate ("which Elliot do you mean?") and to discover
 * contacts that didn't fit in the always-on roster system block —
 * either because they have no headline yet or because the operator
 * has many contacts and only the most relevant ride along by default
 * (when we add a top-N cap). Agent can also call this with an empty
 * query to enumerate everyone.
 */

import type { Knex } from "knex";
import { listContacts } from "../contacts/queries.js";
import { parseContactMetadata } from "../contacts/bio-loader.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

export interface ContactSearchInput {
  /** Optional case-insensitive substring match against display name and slug. */
  query?: string;
}

export interface ContactSearchEntry {
  slug: string;
  display_name: string;
  /** Lowercase string list of identifier kinds (e.g. ["email", "posix_login"]). Values omitted by design. */
  identifier_kinds: string[];
  has_bio: boolean;
  /** One-line summary; may be `null` when the headline hasn't been generated yet. */
  headline: string | null;
}

export interface ContactSearchOutput {
  matches: ContactSearchEntry[];
}

export interface ContactSearchToolDeps {
  db: Knex;
}

export function createContactSearchTool(
  deps: ContactSearchToolDeps,
): Tool<ContactSearchInput, ContactSearchOutput> {
  return {
    name: "contact_search",
    description:
      "Search the operator's address book by name fragment. Returns a list of " +
      "matches with slug, display name, optional one-line headline, and which " +
      "identifier kinds are on file (no values — use slug-based send tools to " +
      "actually contact someone). Omit `query` to list every contact. " +
      "Read-only.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Case-insensitive substring matched against display name and slug. " +
            "Omit (or pass empty) to list all contacts.",
        },
      },
      required: [],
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
      input: ContactSearchInput,
      unusedContext: ToolContext,
    ): Promise<ToolResult<ContactSearchOutput>> {
      const all = await listContacts(deps.db);
      const q = (input.query ?? "").trim().toLowerCase();
      const filtered =
        q.length === 0
          ? all
          : all.filter(
              (c) => c.display_name.toLowerCase().includes(q) || c.slug.toLowerCase().includes(q),
            );

      // Pull identifier kinds for the matched set in one go — avoids
      // N+1 database queries when the agent searches with an empty
      // query against a large address book.
      const ids = filtered.map((c) => c.id);
      const kindRows =
        ids.length === 0
          ? []
          : ((await deps
              .db("contact_identifiers")
              .whereIn("contact_id", ids)
              .select("contact_id", "kind")) as { contact_id: string; kind: string }[]);
      const kindsByContact = new Map<string, Set<string>>();
      for (const row of kindRows) {
        const existing = kindsByContact.get(row.contact_id) ?? new Set();
        existing.add(row.kind);
        kindsByContact.set(row.contact_id, existing);
      }

      const matches: ContactSearchEntry[] = filtered.map((c) => {
        const meta = parseContactMetadata(c.metadata);
        return {
          slug: c.slug,
          display_name: c.display_name,
          identifier_kinds: [...(kindsByContact.get(c.id) ?? new Set<string>())].sort(),
          has_bio: c.bio_path !== null,
          headline: meta.headline ?? null,
        };
      });

      return { success: true, content: { matches } };
    },
  };
}
