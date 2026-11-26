/**
 * standard-2026-04 — the default memory strategy.
 *
 * Reads SOUL.md, SAFETY.md, core, the long-term memory catalog (M49: an
 * index, pinned topics and recent dailies, see `long-term-catalog.ts`) and
 * short-term memory from the well-known directories, and assembles them into
 * ordered system blocks with cache hints.
 *
 * Consolidation and dream methods are stubbed — they become real in M19.
 *
 * See docs/memory.md for the full design.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Knex } from "knex";
import { log } from "../../../lib/log.js";
import type { AliasMap } from "../../../providers/aliases.js";
import type {
  MemoryBlock,
  MemoryScope,
  MemorySnapshot,
  MemoryStrategy,
  TurnCompressionResult,
} from "../../types.js";
import { SHORT_TERM_SELF_BUCKET } from "../../types.js";
import { catalogReadStats } from "../../../catalog/reads.js";
import {
  buildLongTermContext,
  DEFAULT_LONG_TERM_CATALOG_CONFIG,
  MEMORY_CATALOG,
  type LongTermCatalogConfig,
} from "../../long-term-catalog.js";
import {
  compressTurnForStandardStrategy,
  DEFAULT_COMPRESSION_CONFIG,
  type StandardCompressionConfig,
} from "./compression.js";
import { hasErrnoCode } from "../../../lib/expected-errors.js";

export interface StandardStrategyDeps {
  /**
   * Database connection (used for compression, and for catalog read counts
   * when choosing pinned topics). Optional — omit in read-only contexts.
   */
  db?: Knex;
  /** Model aliases (used for compression). Optional — omit in read-only contexts. */
  aliases?: AliasMap;
  /** Overrides for the default compression config. Merged shallowly. */
  compression?: Partial<StandardCompressionConfig>;
  /** Long-term memory catalog settings (M49). Defaults from `MEMORY_DEFAULTS`. */
  longTerm?: Partial<LongTermCatalogConfig>;
}

export interface StandardStrategyPaths {
  /** Path to SOUL.md (e.g., ~/.sycamore/SOUL.md). */
  soul: string;
  /** Path to SAFETY.md (e.g., ~/.sycamore/SAFETY.md). */
  safety: string;
  /** Path to core.md (e.g., ~/.sycamore/memory/core.md). */
  core: string;
  /** Directory containing long-term memory files. */
  longTerm: string;
  /** Directory containing short-term memory files. */
  shortTerm: string;
}

/**
 * Read a single file, returning its content or null if it doesn't exist.
 */
function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Read all .md files in a directory, sorted by filename (alphabetical).
 * Returns an empty array if the directory doesn't exist.
 */
function readMarkdownDir(dirPath: string): { name: string; content: string }[] {
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  return entries
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((name) => ({
      name,
      content: readFileSync(join(dirPath, name), "utf-8"),
    }));
}

/**
 * All-time read counts per memory-catalog entry, for choosing which pinned
 * topics fit the budget. A failure here must not break prompt assembly, so it
 * logs and falls back to no counts (pins are then chosen by slug).
 */
async function memoryReadCounts(db: Knex): Promise<Map<string, number>> {
  try {
    const stats = await catalogReadStats(db, MEMORY_CATALOG);
    return new Map(stats.map((s) => [s.entry, s.reads]));
  } catch (err) {
    log.warn("memory: couldn't read catalog read counts, ordering pinned topics by name", {
      error: err,
    });
    return new Map();
  }
}

/**
 * Merge multiple memory files into a single block, separated by headings.
 */
function mergeFiles(files: { name: string; content: string }[]): string {
  if (files.length === 0) return "";
  if (files.length === 1) return files[0].content.trim();

  return files.map((f) => f.content.trim()).join("\n\n---\n\n");
}

/**
 * Collect mtime for a file, or 0 if it doesn't exist.
 */
function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      log.warn("memory: can't stat a memory file", { path, error });
    }
    return 0;
  }
}

/**
 * Collect mtimes for all .md files in a directory.
 */
function dirMtimes(dirPath: string): number[] {
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      log.warn("memory: can't read a memory directory", { path: dirPath, error });
    }
    return [];
  }
  return entries.filter((f) => f.endsWith(".md")).map((f) => mtimeMs(join(dirPath, f)));
}

/**
 * Collect mtimes for every .md file under a short-term root:
 * - direct children (pre-M27.6 grandfathered pool)
 * - .md files in immediate subdirs (M27.6 per-contact layout)
 *
 * Used by `snapshot()` so a new file in any contact's subdir flips the
 * fingerprint and invalidates the memory cache.
 */
function shortTermMtimes(shortTermRoot: string): number[] {
  let entries: { name: string; isDir: boolean }[];
  try {
    entries = readdirSync(shortTermRoot, { withFileTypes: true }).map((e) => ({
      name: e.name,
      isDir: e.isDirectory(),
    }));
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      log.warn("memory: can't read the short-term directory", { path: shortTermRoot, error });
    }
    return [];
  }

  const mtimes: number[] = [];
  for (const entry of entries) {
    if (!entry.isDir && entry.name.endsWith(".md")) {
      mtimes.push(mtimeMs(join(shortTermRoot, entry.name)));
    }
    if (entry.isDir) {
      mtimes.push(...dirMtimes(join(shortTermRoot, entry.name)));
    }
  }
  return mtimes;
}

export function createStandardStrategy(
  paths: StandardStrategyPaths,
  deps: StandardStrategyDeps = {},
): MemoryStrategy {
  const compressionConfig: StandardCompressionConfig = {
    ...DEFAULT_COMPRESSION_CONFIG,
    ...(deps.compression ?? {}),
  };
  const longTermConfig: LongTermCatalogConfig = {
    ...DEFAULT_LONG_TERM_CATALOG_CONFIG,
    ...(deps.longTerm ?? {}),
  };

  return {
    name: "standard-2026-04",
    description: "Three-tier markdown memory with file-based persistence",

    async assembleContext(scope: MemoryScope): Promise<MemoryBlock[]> {
      const blocks: MemoryBlock[] = [];

      // Tier 1: SOUL.md
      const soulContent = readFileOrNull(paths.soul);
      if (soulContent && soulContent.trim().length > 0) {
        blocks.push({
          tier: "soul",
          content: soulContent.trim(),
          cacheHint: "ephemeral",
        });
      }

      // Tier 2: SAFETY.md
      // Operator-owned cross-cutting safety principles. Sits between
      // identity (SOUL) and accumulated knowledge (core) so the model
      // reads "who you are → how you should operate → what you know"
      // in that order. Tool-specific safety rides with each tool's
      // description and is not assembled here.
      const safetyContent = readFileOrNull(paths.safety);
      if (safetyContent && safetyContent.trim().length > 0) {
        blocks.push({
          tier: "safety",
          content: safetyContent.trim(),
          cacheHint: "ephemeral",
        });
      }

      // Tier 3: Core memory
      const coreContent = readFileOrNull(paths.core);
      if (coreContent && coreContent.trim().length > 0) {
        blocks.push({
          tier: "core",
          content: coreContent.trim(),
          cacheHint: "ephemeral",
        });
      }

      // Tier 4: Long-term memory, as a catalog (M49): an index, pinned topics,
      // recent dailies. Everything else the agent opens with catalog_read.
      const readCounts = deps.db ? await memoryReadCounts(deps.db) : new Map<string, number>();
      const longTerm = buildLongTermContext(paths.longTerm, longTermConfig, readCounts);
      if (longTerm.text.length > 0) {
        blocks.push({
          tier: "long-term",
          content: longTerm.text,
          cacheHint: "ephemeral",
        });
      }

      // Tier 5: Short-term memory
      // Skipped for task iterations: short-term is consolidated chat
      // continuity that doesn't apply to task work. Tasks already have
      // their genesis snapshot for "why I exist" and their iteration
      // history for "what I've done so far". Including short-term in
      // every iteration's prompt is a meaningful per-iteration token
      // tax for no behavioural benefit. Chat and handler flows still
      // get the tier as before.
      //
      // Per-contact scoping (M27.6): when the scope carries a contactId,
      // read `short-term/<contactId>/` on top of any legacy `.md` files
      // still sitting directly in `short-term/` (grandfathered pool
      // from before the M27.6 bucketing; empty on a freshly-migrated
      // install). Without a contactId — typically handler flow — only
      // the grandfathered pool is read, because there's no specific
      // contact to scope to and every contact's summaries would defeat
      // the context-focus goal of the refactor.
      let shortTermFiles: { name: string; content: string }[] = [];
      if (scope.flow !== "task_iteration") {
        const grandfathered = readMarkdownDir(paths.shortTerm);
        // The inner monologue (M50) reads its own `self` bucket, never a
        // contact's; a chat reads its contact's bucket, never `self`.
        let bucketDir: string | undefined;
        if (scope.self) {
          bucketDir = join(paths.shortTerm, SHORT_TERM_SELF_BUCKET);
        } else if (scope.contactId) {
          bucketDir = join(paths.shortTerm, scope.contactId);
        }
        const perBucket = bucketDir ? readMarkdownDir(bucketDir) : [];
        shortTermFiles = [...grandfathered, ...perBucket];
        const shortTermContent = mergeFiles(shortTermFiles);
        if (shortTermContent.length > 0) {
          blocks.push({
            tier: "short-term",
            content: shortTermContent,
            cacheHint: "none",
          });
        }
      }

      log.debug("memory assembled", {
        tiers: blocks.length,
        flow: scope.flow,
        soul: soulContent ? "present" : "absent",
        safety: safetyContent ? "present" : "absent",
        core: coreContent ? "present" : "absent",
        longTermTopics: longTerm.topics,
        longTermPinned: longTerm.pinnedLoaded.length,
        longTermRecentDailies: longTerm.recentDailies.length,
        longTermOlderDailies: longTerm.olderDailies.length,
        shortTermFiles: shortTermFiles.length,
        shortTermSkipped: scope.flow === "task_iteration",
      });

      return blocks;
    },

    async snapshot(): Promise<MemorySnapshot> {
      const mtimes: number[] = [
        mtimeMs(paths.soul),
        mtimeMs(paths.safety),
        mtimeMs(paths.core),
        ...dirMtimes(paths.longTerm),
        ...shortTermMtimes(paths.shortTerm),
      ];

      const hash = createHash("sha256");
      for (const t of mtimes) {
        hash.update(String(t));
      }
      const fingerprint = hash.digest("hex").slice(0, 16);

      return { fingerprint, takenAt: Date.now() };
    },

    async consolidateConversation(_conversationId: string): Promise<void> {
      // Stubbed until M19.
      log.debug("consolidateConversation called (stub)", { _conversationId });
    },

    async consolidateTask(_taskId: string): Promise<void> {
      // Stubbed until M19.
      log.debug("consolidateTask called (stub)", { _taskId });
    },

    async compressTurn(turnId: string): Promise<TurnCompressionResult> {
      if (!deps.db || !deps.aliases) {
        throw new Error(
          "standard-2026-04: compressTurn requires db and aliases to be provided at construction",
        );
      }
      return compressTurnForStandardStrategy(
        { db: deps.db, aliases: deps.aliases },
        compressionConfig,
        turnId,
      );
    },

    async dream(): Promise<void> {
      // Stubbed until M19.
      log.info("dream called (stub) — no-op until M19");
    },

    dreamRequiresExclusiveLock(): boolean {
      return true;
    },
  };
}
