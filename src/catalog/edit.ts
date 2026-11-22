/**
 * Editing a catalog entry's frontmatter (M49): pinning, and the summaries
 * `reindex` writes. The body is never touched here.
 *
 * Every write snapshots the file into the vault first (when a vault is given)
 * and replaces it atomically, the same as the dream and the decant. Callers
 * hold the memory lock around this so it can't race a nightly write.
 */

import { readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import type { PrunePolicy, Vault } from "../vault/index.js";
import { parseFrontmatter, renderFrontmatter } from "./frontmatter.js";
import { resolveCatalogEntryPath } from "./catalog.js";

export interface EntryEditOptions {
  /** Snapshot before writing. Omit only for tests and throwaway copies. */
  vault?: Vault;
  prunePolicy?: PrunePolicy;
}

/**
 * Set (string) or remove (null) frontmatter fields on an entry. Other fields
 * keep their order; new ones are appended. Returns false, and writes nothing,
 * when the result would be identical.
 */
export function setCatalogEntryFields(
  dir: string,
  slug: string,
  updates: Readonly<Record<string, string | null>>,
  options: EntryEditOptions = {},
): boolean {
  const path = resolveCatalogEntryPath(dir, slug);
  const raw = readFileSync(path, "utf-8");
  const { fields, body } = parseFrontmatter(raw, path);

  const next: Record<string, string> = { ...fields };
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }

  const rendered = Object.keys(next).length > 0 ? renderFrontmatter(next, body) : `${body}\n`;
  if (rendered === raw) return false;

  if (options.vault) {
    // A failed snapshot throws, and the file stays as it was.
    options.vault.backup(path);
  }
  atomicWriteFileSync(path, rendered);
  if (options.vault && options.prunePolicy) {
    options.vault.prune(path, options.prunePolicy);
  }
  return true;
}
