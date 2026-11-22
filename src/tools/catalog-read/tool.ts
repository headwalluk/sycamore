/**
 * `catalog_read` — open one entry of a catalog (M49).
 *
 * Catalogs are directories of markdown documents whose index is always in
 * context (see `src/catalog/catalog.ts`). The index is a pointer; this tool
 * returns the document itself. In v1 the only catalog is `memory`: the agent's
 * long-term memory, whose index the memory strategy injects into every request.
 *
 * Read-only. Entries are addressed by slug and resolved inside the catalog's
 * directory, so the model can't use this to read anything else on disk. Each
 * successful read is recorded in `catalog_reads`; those counts are how we learn
 * which memories are actually used, and what to pin.
 *
 * Always enabled when registered (see `ToolRegistry.registerAlwaysEnabled`):
 * the memory block tells the model to use it, so it must exist.
 */

import type { Knex } from "knex";
import { log } from "../../lib/log.js";
import { CATALOG_READ_TOOL, CatalogEntryError, readCatalogEntry } from "../../catalog/catalog.js";
import { recordCatalogRead } from "../../catalog/reads.js";
import type { Tool, ToolContext, ToolResult } from "../types.js";

export interface CatalogReadInput {
  /** Which catalog, e.g. `memory`. */
  catalog: string;
  /** The entry's name, as shown in backticks in the catalog's index. */
  entry: string;
}

export interface CatalogReadToolDeps {
  /** Catalog name → absolute directory. */
  catalogs: Readonly<Record<string, string>>;
  /** For recording reads. When absent, reads aren't counted (logged once per call). */
  db?: Knex;
}

export function createCatalogReadTool(deps: CatalogReadToolDeps): Tool<CatalogReadInput, string> {
  const catalogNames = Object.keys(deps.catalogs).sort();

  return {
    name: CATALOG_READ_TOOL,
    description:
      "Open one entry from a catalog and return its full content. A catalog is a set of " +
      "documents whose index (one line per entry) is already in your context; the index is a " +
      "pointer, this returns the document. Use it whenever the conversation touches an entry, " +
      "before relying on the one-line summary. " +
      `Catalogs: ${catalogNames.map((n) => `"${n}"`).join(", ")}. Read-only.`,
    input_schema: {
      type: "object",
      properties: {
        catalog: {
          type: "string",
          enum: catalogNames,
          description: 'Which catalog. "memory" is your long-term memory.',
        },
        entry: {
          type: "string",
          description: "The entry's name exactly as shown in backticks in the index.",
        },
      },
      required: ["catalog", "entry"],
    },
    category: "introspection",
    capability_tags: [],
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

    async handler(input: CatalogReadInput, context: ToolContext): Promise<ToolResult<string>> {
      const dir = deps.catalogs[input.catalog];
      if (!dir) {
        return {
          success: false,
          content: "",
          error: {
            code: "unknown_catalog",
            message: `No catalog "${input.catalog}". Catalogs: ${catalogNames.join(", ")}.`,
          },
        };
      }

      let entry;
      try {
        entry = readCatalogEntry(dir, input.entry);
      } catch (err) {
        if (err instanceof CatalogEntryError) {
          return {
            success: false,
            content: "",
            error: {
              code: "entry_not_found",
              message: `${err.message} in catalog "${input.catalog}". Check the index for the exact name.`,
            },
          };
        }
        throw err;
      }

      if (deps.db) {
        try {
          await recordCatalogRead(deps.db, {
            catalog: input.catalog,
            entry: entry.slug,
            conversationId: context.conversation?.id ?? null,
          });
        } catch (err) {
          // Counting is observability; a failed insert mustn't lose the read.
          log.warn("catalog_read: couldn't record the read", {
            catalog: input.catalog,
            entry: entry.slug,
            error: err,
          });
        }
      }

      return { success: true, content: entry.body };
    },
  };
}
