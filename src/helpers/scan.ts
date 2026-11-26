/**
 * Helper discovery scanner (M31.1).
 *
 * Enumerates `~/helpers/*` and, for each subdirectory, tries to
 * parse a `README.md` first and `SKILL.md` second. Returns the list
 * of successfully parsed helpers, sorted by slug for stable output.
 *
 * Read-fresh; no caching. M31.2 may later add an mtime-based
 * in-memory cache, gated on empirical measurement against a
 * community skills repo of 100+ entries.
 *
 * Resolution rules:
 *   - README.md is preferred; SKILL.md is the fallback.
 *   - A file only wins if it exists AND parses AND has required
 *     fields. A broken README.md falls through to SKILL.md.
 *   - When both files successfully parse, README.md wins and the
 *     scanner emits an info-log naming the selection.
 *   - When neither resolves, the directory is silently skipped.
 *     A debug log helps operators diagnose via `[log] level = "debug"`.
 *
 * Emits warnings for:
 *   - `name` collisions across helpers (two helpers with the same
 *     frontmatter `name` value — almost always an operator mistake).
 */

import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { log } from "../lib/log.js";
import { getDefaultHelperScanCache } from "./cache.js";
import { summariseHelperForms } from "../forms/helper-forms.js";
import { parseHelperMetadata } from "./parse.js";
import type {
  Helper,
  HelperMetadataFile,
  ParseResult,
  ScanResult,
  SkippedHelper,
} from "./types.js";

const METADATA_FILE_PREFERENCE: HelperMetadataFile[] = ["README.md", "SKILL.md"];

/**
 * Scan a helpers root directory. Returns a `ScanResult` carrying the
 * sorted list of valid helpers, the list of skipped directories with
 * their reasons, and the union of unrecognised frontmatter keys
 * observed across all valid helpers.
 *
 * Per-request callers (`appendHelperBlocks` in
 * `src/helpers/index.ts`) only need `result.helpers`. The startup
 * scan in `src/app.ts` uses the other two fields to populate the
 * banner and to emit a one-time "additional helper meta fields" log.
 */
export async function scanHelpers(helpersRoot: string): Promise<ScanResult> {
  const startedAtMs = performance.now();
  const finalise = (
    helpers: Helper[],
    skipped: SkippedHelper[],
    unknownFields: string[],
  ): ScanResult => ({
    helpers,
    skipped,
    unknownFields,
    durationMs: Math.round((performance.now() - startedAtMs) * 1000) / 1000,
  });

  let entries: string[];
  try {
    entries = await readdir(helpersRoot);
  } catch (err: unknown) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      // Root doesn't exist — no helpers configured, not an error.
      return finalise([], [], []);
    }
    log.warn("helpers: failed to read helpers root", {
      helpersRoot,
      error: err instanceof Error ? err.message : String(err),
    });
    return finalise([], [], []);
  }

  const helpers: Helper[] = [];
  const skipped: SkippedHelper[] = [];
  const unknownFieldSet = new Set<string>();
  // Track every metadata-file path the scan visited successfully so
  // the cache's eviction sweep at the end drops entries for helpers
  // that disappeared since the previous scan (deleted directory,
  // removed metadata file, switched README ↔ SKILL).
  const currentMetadataPaths = new Set<string>();
  const cache = getDefaultHelperScanCache();

  for (const slug of entries) {
    // Skip dotfiles and hidden directories — reserved for operator
    // use (e.g. a shared `.config/` sibling dir, as called out in
    // the planning doc).
    if (slug.startsWith(".")) continue;

    const dirPath = join(helpersRoot, slug);

    // Ensure it's a directory. Regular files directly under
    // helpers-root are silently ignored (operators sometimes drop
    // notes-to-self there).
    let isDir: boolean;
    try {
      const st = await stat(dirPath);
      isDir = st.isDirectory();
    } catch (error) {
      log.debug("helpers: can't stat entry, skipping", { path: dirPath, error });
      continue;
    }
    if (!isDir) continue;

    const outcome = await tryResolveHelper(slug, dirPath);
    if (outcome.kind === "ok") {
      helpers.push(outcome.helper);
      for (const field of outcome.unknownFields) unknownFieldSet.add(field);
      currentMetadataPaths.add(outcome.helper.metadataPath);
    } else {
      skipped.push(outcome.skipped);
    }
  }

  cache.evictExcept(currentMetadataPaths);

  helpers.sort((left, right) => left.slug.localeCompare(right.slug));
  warnOnNameCollisions(helpers);

  const unknownFields = Array.from(unknownFieldSet).sort();
  return finalise(helpers, skipped, unknownFields);
}

/**
 * Outcome of a single subdirectory's resolution attempt — either an
 * `ok` carrying the helper + the unknown-frontmatter-keys it had, or
 * a `skipped` carrying the reason so the scanner can surface it in
 * the startup banner.
 */
export type ResolveOutcome =
  | { kind: "ok"; helper: Helper; unknownFields: string[] }
  | { kind: "skipped"; skipped: SkippedHelper };

/**
 * Try README.md first, then SKILL.md. Return the first valid parse
 * (with its unknown-fields list), or a `skipped` outcome explaining
 * why neither resolved.
 *
 * When both files exist AND parse with required fields, README.md
 * wins and an info-log names the selection — operators see the
 * trail when they wonder why their SKILL.md edits aren't taking
 * effect.
 */
export async function tryResolveHelper(slug: string, dirPath: string): Promise<ResolveOutcome> {
  const attempts: { file: HelperMetadataFile; result: ParseResult }[] = [];
  const cache = getDefaultHelperScanCache();

  for (const file of METADATA_FILE_PREFERENCE) {
    const filePath = join(dirPath, file);

    // Stat first — cheap, lets us consult the cache before paying
    // the readFile + YAML-parse cost (M31.2). If the file's missing
    // (ENOENT), fall through to the next candidate just like before.
    let mtimeMs: number;
    try {
      const st = await stat(filePath);
      mtimeMs = st.mtimeMs;
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT") continue;
      log.debug("helpers: metadata stat failed", {
        slug,
        file,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    // Cache hit: reuse the previous parse verbatim. The unknown-fields
    // list is preserved on the entry so the scanner's union stays
    // correct across hits.
    const cached = cache.get(filePath, mtimeMs);
    if (cached) {
      attempts.push({
        file,
        result: { kind: "success", helper: cached.helper, unknownFields: cached.unknownFields },
      });
      break;
    }

    // Cache miss: read + parse + store.
    let raw: string;
    try {
      raw = await readFile(filePath, "utf-8");
    } catch (err: unknown) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT") continue;
      log.debug("helpers: metadata read failed", {
        slug,
        file,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const result = parseHelperMetadata({
      slug,
      dirPath,
      metadataFile: file,
      raw,
    });
    if (result.kind === "success") {
      cache.set(filePath, {
        helper: result.helper,
        mtimeMs,
        unknownFields: result.unknownFields,
      });
    }
    attempts.push({ file, result });
    if (result.kind === "success") break;
  }

  const successful = attempts.filter(
    (
      attempt,
    ): attempt is { file: HelperMetadataFile; result: Extract<ParseResult, { kind: "success" }> } =>
      attempt.result.kind === "success",
  );

  if (successful.length === 0) {
    if (attempts.length > 0) {
      const first = attempts[0];
      if (first.result.kind === "failure") {
        log.debug("helpers: skipping helper (no valid metadata)", {
          slug,
          lastAttempt: first.file,
          reason: first.result.reason,
          detail: first.result.detail,
        });
        return {
          kind: "skipped",
          skipped: {
            slug,
            reason: first.result.reason,
            detail: first.result.detail,
          },
        };
      }
    }
    // No metadata files at all — silent skip for dirs operators use
    // as scratch or config-sharing space.
    log.debug("helpers: skipping helper (no README.md or SKILL.md)", { slug });
    return { kind: "skipped", skipped: { slug, reason: "no-metadata-file" } };
  }

  // If both files successfully parsed, README.md (first in
  // preference order) wins; emit an info-log naming the selection.
  if (successful.length > 1) {
    log.info("helpers: both README.md and SKILL.md valid — using README.md", { slug });
    const chosen = successful.find((attempt) => attempt.file === "README.md");
    if (chosen) {
      return {
        kind: "ok",
        helper: await withForms(chosen.result.helper),
        unknownFields: chosen.result.unknownFields,
      };
    }
  }

  const only = successful[0];
  return {
    kind: "ok",
    helper: await withForms(only.result.helper),
    unknownFields: only.result.unknownFields,
  };
}

/**
 * Surface name collisions — two helpers with the same frontmatter
 * `name` value. Almost always a mistake. Per the planning doc, slug
 * collisions can't happen (filesystem uniqueness); only display-
 * name collisions are checked here.
 */
function warnOnNameCollisions(helpers: Helper[]): void {
  const byName = new Map<string, string[]>();
  for (const helper of helpers) {
    const existing = byName.get(helper.name) ?? [];
    existing.push(helper.slug);
    byName.set(helper.name, existing);
  }
  for (const [name, slugs] of byName) {
    if (slugs.length > 1) {
      log.warn("helpers: name collision across helpers", {
        name,
        slugs,
      });
    }
  }
}

/**
 * Attach the helper's valid forms. Read on every scan rather than cached with the metadata, since
 * the forms folder changes independently of the README. Invalid forms are left out here and
 * reported by `sycamore helpers validate` and doctor.
 */
async function withForms(helper: Helper): Promise<Helper> {
  const forms = await summariseHelperForms(helper.dirPath, helper.secrets);
  return forms.length > 0 ? { ...helper, forms } : helper;
}
