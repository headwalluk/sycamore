/**
 * Catalogs (M49): a directory of markdown entries with an always-present index.
 *
 * A catalog is the shape shared by long-term memory, M45's TOC directories and
 * the bundled docs: a set of documents too large to put in every request, plus
 * a small index that is. The agent sees the index, and opens an entry with
 * `catalog_read` when the conversation needs it.
 *
 * This module is the generic, policy-free part: listing entries with their
 * metadata, reading one entry safely, and rendering an index. What a given
 * catalog contains, and who may read or write it, is decided by the catalog
 * that uses it (see `src/memory/long-term-catalog.ts`).
 *
 * Entries are addressed by **slug** (the filename without `.md`), never by
 * path. A slug is validated and the resolved file must sit directly inside the
 * catalog's directory, so a model-supplied name can't escape it.
 */

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { estimateTokens } from "../memory/token-estimator.js";
import { parseFrontmatter } from "./frontmatter.js";

export const CATALOG_ENTRY_EXTENSION = ".md";

/** The model tool that reads a catalog entry. Named here so index text can refer to it. */
export const CATALOG_READ_TOOL = "catalog_read";

/** Frontmatter keys the catalog layer understands. Others are kept but ignored. */
export const CATALOG_FIELDS = {
  title: "title",
  summary: "summary",
  pinned: "pinned",
  updated: "updated",
} as const;

/**
 * A valid slug: letters, digits, dots, hyphens and underscores, starting with
 * a letter or digit. Case is allowed because the dream's daily filenames carry
 * ISO timestamps (`2026-07-05T02-00-00-000Z-dream`).
 */
const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const H1_PATTERN = /^#\s+(.+)$/m;

export interface CatalogEntry {
  /** Filename without `.md`. How the entry is addressed. */
  slug: string;
  /** From frontmatter, else the first H1, else the slug. */
  title: string;
  /** One-line description for the index. Undefined until reindexed. */
  summary: string | undefined;
  /** Whether the entry is pinned (loaded in full rather than listed). */
  pinned: boolean;
  /** Frontmatter `updated`, if present. */
  updated: string | undefined;
  /** Estimated tokens of the body (frontmatter excluded). */
  tokens: number;
  /** Every frontmatter field, for callers that need more than the above. */
  fields: Record<string, string>;
  /** The body with frontmatter removed. */
  body: string;
}

export class CatalogEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogEntryError";
  }
}

/** Build an entry from a file's raw content. Exported for tests. */
export function parseCatalogEntry(slug: string, raw: string, sourcePath: string): CatalogEntry {
  const { fields, body } = parseFrontmatter(raw, sourcePath);
  const heading = body.match(H1_PATTERN);
  const title = fields[CATALOG_FIELDS.title] ?? heading?.[1].trim() ?? slug;
  const pinnedValue = fields[CATALOG_FIELDS.pinned]?.toLowerCase();

  return {
    slug,
    title,
    summary: fields[CATALOG_FIELDS.summary],
    pinned: pinnedValue === "true" || pinnedValue === "yes",
    updated: fields[CATALOG_FIELDS.updated],
    tokens: estimateTokens(body),
    fields,
    body,
  };
}

/**
 * List a catalog's entries, sorted by slug. `include` filters on the filename
 * (with extension); by default every `.md` file is an entry. Subdirectories are
 * not read. A missing directory is an empty catalog, not an error.
 */
export function listCatalogEntries(
  dir: string,
  include: (fileName: string) => boolean = () => true,
): CatalogEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const entries: CatalogEntry[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(CATALOG_ENTRY_EXTENSION) || !include(name)) continue;
    const path = join(dir, name);
    if (!statSync(path).isFile()) continue;
    const slug = name.slice(0, -CATALOG_ENTRY_EXTENSION.length);
    entries.push(parseCatalogEntry(slug, readFileSync(path, "utf-8"), path));
  }
  return entries;
}

/**
 * Resolve a slug to its file inside `dir`, or throw `CatalogEntryError`. Checks
 * the slug's shape, that the file exists, and that its real path (symlinks
 * followed) is directly inside the catalog directory's real path.
 */
export function resolveCatalogEntryPath(dir: string, slug: string): string {
  const trimmed = slug.trim().replace(/\.md$/i, "");
  if (!SLUG_PATTERN.test(trimmed) || trimmed.includes("..")) {
    throw new CatalogEntryError(`"${slug}" isn't a valid entry name`);
  }

  const path = join(dir, trimmed + CATALOG_ENTRY_EXTENSION);
  let realPath: string;
  let realDir: string;
  try {
    realPath = realpathSync(path);
    realDir = realpathSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CatalogEntryError(`no entry "${trimmed}"`);
    }
    throw err;
  }

  const isDirectChild = dirname(realPath) === realDir && basename(realPath) === basename(path);
  if (!isDirectChild || !statSync(realPath).isFile()) {
    throw new CatalogEntryError(`"${slug}" isn't an entry in this catalog`);
  }
  return realPath;
}

/** Read one entry by slug. Throws `CatalogEntryError` for an unknown or invalid slug. */
export function readCatalogEntry(dir: string, slug: string): CatalogEntry {
  const path = resolveCatalogEntryPath(dir, slug);
  const canonicalSlug = basename(path, CATALOG_ENTRY_EXTENSION);
  return parseCatalogEntry(canonicalSlug, readFileSync(path, "utf-8"), path);
}

/** Round a token count for the index: "≈400 tokens", "≈3.3k tokens". */
function formatTokens(tokens: number): string {
  const thousand = 1000;
  if (tokens < thousand) return `≈${tokens} tokens`;
  return `≈${(tokens / thousand).toFixed(1)}k tokens`;
}

/** One index line: slug, title, summary and size. */
export function renderIndexLine(entry: CatalogEntry): string {
  const description = entry.summary ? `${entry.title}: ${entry.summary}` : entry.title;
  return `- \`${entry.slug}\` | ${description} | ${formatTokens(entry.tokens)}`;
}
