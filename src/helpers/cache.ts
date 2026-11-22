/**
 * Helper scan cache (M31.2).
 *
 * In-memory mtime-keyed cache for parsed helpers. The scanner stats
 * each metadata file (README.md or SKILL.md) and consults the cache
 * before paying the readFile + YAML-parse cost. Cache hit ⇒ reuse
 * the previous Helper object verbatim; cache miss ⇒ parse and store.
 *
 * Why this exists:
 *   The first real-world measurement (2026-04-25, Pi 4, 105 helpers
 *   from a Product Manager Skills clone) showed a 296ms cold scan
 *   and 222ms on a warm restart — a 74ms delta from kernel page
 *   cache, leaving ~222ms of YAML-parse cost the OS can't help with.
 *   Per-request scans (one per LLM turn) added that latency to every
 *   chat / task / handler dispatch. Above the planning doc's 50ms
 *   threshold, so M31.2 earned its place.
 *
 * Why mtime, not content hash:
 *   stat() is microseconds-cheap and lets us skip readFile entirely
 *   on cache hit. mtimeMs has millisecond precision on every
 *   filesystem we support. Two operator edits within the same ms
 *   would tie the mtime check, but realistically operators don't
 *   edit a helper twice in 1ms.
 *
 * Same shape as the cache landed in the secrets backend at v0.29.3
 * (`src/secrets/encrypted-file-backend.ts`'s `loadedMtimeMs`).
 *
 * Daemon-wide instance: a module-level singleton lives below.
 * Tests reset via `resetDefaultHelperScanCacheForTests()`.
 */

import type { Helper } from "./types.js";

/**
 * One entry's worth of cached state. Captures the parsed Helper plus
 * the metadata-file mtime that produced it, plus the unknown-fields
 * list (so the scanner's union remains correct even when every
 * helper is a cache hit).
 */
export interface CacheEntry {
  helper: Helper;
  /** mtimeMs of the metadata file (README.md or SKILL.md) at parse time. */
  mtimeMs: number;
  /** Unrecognised frontmatter keys for this helper, captured at parse time. */
  unknownFields: string[];
}

/** Aggregate cache statistics, surfaced for debugging / future banner work. */
export interface CacheStats {
  hits: number;
  misses: number;
  size: number;
}

/**
 * Mtime-keyed in-memory cache for parsed helpers. Keyed on the
 * absolute path of the metadata file (so a switch from README.md to
 * SKILL.md within the same helper directory is correctly seen as a
 * different cache key — and therefore a miss).
 *
 * Mutates in place; callers don't need to handle return values.
 */
export class HelperScanCache {
  private readonly cache = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;

  /**
   * Look up a cache entry. A returned entry is fresh (its mtime
   * matches what the caller observed); a returned `null` is a miss
   * the caller must satisfy with a readFile + parse.
   */
  get(metadataPath: string, currentMtimeMs: number): CacheEntry | null {
    const entry = this.cache.get(metadataPath);
    if (entry && entry.mtimeMs === currentMtimeMs) {
      this.hits++;
      return entry;
    }
    this.misses++;
    return null;
  }

  /** Store an entry after a successful parse. Overwrites any stale entry. */
  set(metadataPath: string, entry: CacheEntry): void {
    this.cache.set(metadataPath, entry);
  }

  /**
   * Drop entries whose paths aren't in the current scan's set —
   * helper directories that were deleted, renamed, or had their
   * metadata file removed since the previous scan. Keeps cache size
   * bounded by the operator's actual corpus.
   */
  evictExcept(currentPaths: ReadonlySet<string>): void {
    for (const path of this.cache.keys()) {
      if (!currentPaths.has(path)) this.cache.delete(path);
    }
  }

  /** Useful for diagnostics, future banner work, and tests. */
  stats(): CacheStats {
    return { hits: this.hits, misses: this.misses, size: this.cache.size };
  }

  /** Clear everything — for test isolation. Production code shouldn't need this. */
  reset(): void {
    this.cache.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

// ── Module singleton ──────────────────────────────────────────────

/**
 * The daemon-wide cache instance. Both the startup scan (in
 * `src/app.ts`) and per-request scans (via `appendHelperBlocks` in
 * the flow request-builders) share this singleton, so the second
 * scan onward in the daemon's lifetime benefits from the cache.
 *
 * Tests that exercise scanHelpers should call
 * `resetDefaultHelperScanCacheForTests()` in their `beforeEach`
 * to start from a known-cold state — otherwise tests that ran
 * earlier in the file will pollute the singleton.
 */
let defaultCache = new HelperScanCache();

export function getDefaultHelperScanCache(): HelperScanCache {
  return defaultCache;
}

/**
 * Replace the module-level cache with a fresh instance. Test-only
 * escape hatch — production code should never need this.
 */
export function resetDefaultHelperScanCacheForTests(): void {
  defaultCache = new HelperScanCache();
}
