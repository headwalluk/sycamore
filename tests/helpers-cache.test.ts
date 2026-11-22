/**
 * Tests for the M31.2 mtime-keyed scan cache. Exercises the four
 * behaviors that matter:
 *
 *   1. Cache hit on an unchanged file (no readFile, no parse).
 *   2. Cache miss when mtime advances (file edited).
 *   3. New helper directory parsed and added on next scan.
 *   4. Deleted helper directory evicted from the cache on next scan.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanHelpers } from "../src/helpers/scan.js";
import {
  getDefaultHelperScanCache,
  resetDefaultHelperScanCacheForTests,
} from "../src/helpers/cache.js";

describe("HelperScanCache", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sycamore-helper-cache-"));
    resetDefaultHelperScanCacheForTests();
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function helper(slug: string, content: string): void {
    const dir = join(rootDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), content);
  }

  it("populates the cache on first scan; second scan is all hits", async () => {
    helper("alpha", "---\ndescription: A\n---\n");
    helper("beta", "---\ndescription: B\n---\n");
    helper("gamma", "---\ndescription: G\n---\n");

    await scanHelpers(rootDir);
    const afterFirst = getDefaultHelperScanCache().stats();
    expect(afterFirst.size).toBe(3);
    expect(afterFirst.misses).toBe(3);
    expect(afterFirst.hits).toBe(0);

    await scanHelpers(rootDir);
    const afterSecond = getDefaultHelperScanCache().stats();
    expect(afterSecond.size).toBe(3);
    expect(afterSecond.misses).toBe(3); // unchanged: same 3 first-scan misses
    expect(afterSecond.hits).toBe(3); // all three cached
  });

  it("invalidates the cached entry when a metadata file's mtime advances", async () => {
    helper("alpha", "---\ndescription: original\n---\n");

    const first = await scanHelpers(rootDir);
    expect(first.helpers[0].description).toBe("original");

    // Re-write with new content + bump mtime forward (utimesSync
    // guards against same-millisecond race on fast filesystems).
    helper("alpha", "---\ndescription: edited\n---\n");
    const future = Date.now() / 1000 + 5;
    utimesSync(join(rootDir, "alpha", "README.md"), future, future);

    const second = await scanHelpers(rootDir);
    expect(second.helpers[0].description).toBe("edited");

    const stats = getDefaultHelperScanCache().stats();
    // Two cache lookups total — first was a miss (cold), second was
    // a miss (mtime-different).
    expect(stats.misses).toBe(2);
    expect(stats.hits).toBe(0);
  });

  it("picks up a newly-added helper without invalidating cached entries for the others", async () => {
    helper("alpha", "---\ndescription: A\n---\n");
    helper("beta", "---\ndescription: B\n---\n");

    await scanHelpers(rootDir);

    helper("gamma", "---\ndescription: G\n---\n");

    const second = await scanHelpers(rootDir);
    expect(second.helpers.map((h) => h.slug)).toEqual(["alpha", "beta", "gamma"]);

    const stats = getDefaultHelperScanCache().stats();
    // First scan: 2 misses. Second scan: 2 hits (alpha, beta) + 1
    // miss (gamma — new). Misses total 3, hits total 2.
    expect(stats.misses).toBe(3);
    expect(stats.hits).toBe(2);
    expect(stats.size).toBe(3);
  });

  it("evicts cache entries when their helper directory is removed", async () => {
    helper("alpha", "---\ndescription: A\n---\n");
    helper("beta", "---\ndescription: B\n---\n");
    helper("gamma", "---\ndescription: G\n---\n");

    await scanHelpers(rootDir);
    expect(getDefaultHelperScanCache().stats().size).toBe(3);

    rmSync(join(rootDir, "beta"), { recursive: true, force: true });

    const second = await scanHelpers(rootDir);
    expect(second.helpers.map((h) => h.slug)).toEqual(["alpha", "gamma"]);
    // Cache shrunk: beta evicted because its path wasn't in this
    // scan's currentMetadataPaths set.
    expect(getDefaultHelperScanCache().stats().size).toBe(2);
  });

  it("evicts when a helper switches from README.md to SKILL.md", async () => {
    // Subtle case: same slug, different metadata file → different
    // cache key. Old README.md cache entry should evict.
    helper("hybrid", "---\ndescription: via README\n---\n");
    await scanHelpers(rootDir);

    rmSync(join(rootDir, "hybrid", "README.md"));
    writeFileSync(join(rootDir, "hybrid", "SKILL.md"), "---\ndescription: via SKILL\n---\n");

    const second = await scanHelpers(rootDir);
    expect(second.helpers).toHaveLength(1);
    expect(second.helpers[0].metadataFile).toBe("SKILL.md");
    expect(second.helpers[0].description).toBe("via SKILL");
    // Cache size still 1: SKILL.md path replaced README.md path.
    expect(getDefaultHelperScanCache().stats().size).toBe(1);
  });

  it("reset() clears all entries and counters", async () => {
    helper("alpha", "---\ndescription: A\n---\n");
    await scanHelpers(rootDir);
    const before = getDefaultHelperScanCache().stats();
    expect(before.size).toBe(1);

    getDefaultHelperScanCache().reset();
    const after = getDefaultHelperScanCache().stats();
    expect(after.size).toBe(0);
    expect(after.hits).toBe(0);
    expect(after.misses).toBe(0);
  });

  it("preserves unknownFields across cache hits", async () => {
    helper(
      "rich",
      "---\ndescription: A skill from a community repo\nintent: longer prose\ntype: interactive\n---\n",
    );

    const first = await scanHelpers(rootDir);
    expect(first.unknownFields).toEqual(["intent", "type"]);

    const second = await scanHelpers(rootDir);
    // unknownFields aggregation must work even when every helper
    // is a cache hit — the cached entry remembers them.
    expect(second.unknownFields).toEqual(["intent", "type"]);
    expect(getDefaultHelperScanCache().stats().hits).toBe(1);
  });
});
