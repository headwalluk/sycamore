/**
 * `sycamore catalog` — inspect and maintain catalogs (M49).
 *
 *   sycamore catalog list <catalog>            entries, pins, sizes, summaries
 *   sycamore catalog show <catalog> <entry>    one entry in full
 *   sycamore catalog pin <catalog> <entry>     load an entry in full on every request
 *   sycamore catalog unpin <catalog> <entry>
 *   sycamore catalog stats <catalog>           read counts, and pin suggestions
 *   sycamore catalog reindex <catalog>         write missing one-line summaries
 *
 * In v1 the only catalog is `memory`, the agent's long-term memory. Pinning is
 * operator-only (security rule 3: the model can read memory, never change what
 * it trusts or loads). Writes snapshot into the vault and hold the memory lock,
 * so they can't race the dream or the decant.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { resolveDirectories } from "../../directories.js";
import { loadTomlConfig } from "../../config/toml.js";
import { buildAliasMap } from "../../providers/aliases.js";
import { initProviders } from "../../providers/init.js";
import { createVault } from "../../vault/index.js";
import { acquireProcessLock } from "../../lib/process-lock.js";
import { CATALOG_DEFAULTS, HOUSEKEEPING_DEFAULTS, VAULT_DEFAULTS } from "../../constants.js";
import {
  CATALOG_FIELDS,
  CatalogEntryError,
  listCatalogEntries,
  readCatalogEntry,
  type CatalogEntry,
} from "../../catalog/catalog.js";
import { setCatalogEntryFields, type EntryEditOptions } from "../../catalog/edit.js";
import { catalogReadStats } from "../../catalog/reads.js";
import { summariseEntry } from "../../catalog/summarise.js";
import { isDailyFileName, MEMORY_CATALOG } from "../../memory/long-term-catalog.js";
import { createCliDb } from "../db.js";

const MILLIS_PER_DAY = 24 * 60 * 60 * 1000;

/** Shown when the catalog has no topic files, so "0 of 0" doesn't read as a fault. */
const NO_TOPICS_YET =
  "No topic files yet. Topics are created when housekeeping files daily notes into them:\n" +
  "it runs once more than [memory.long_term].max_daily_files dailies are waiting, or on demand\n" +
  "with `sycamore housekeeping --target long_term --force`.";
const LOCK_HOLDER = "sycamore catalog";

interface CatalogContext {
  name: string;
  dir: string;
  dirs: ReturnType<typeof resolveDirectories>;
  toml: ReturnType<typeof loadTomlConfig>;
}

/** Resolve a catalog name to its directory, or exit with the list of catalogs. */
function openCatalog(name: string): CatalogContext {
  const dirs = resolveDirectories();
  const toml = loadTomlConfig(`${dirs.sycamore}/sycamore.toml`);
  const catalogs: Record<string, string> = {
    [MEMORY_CATALOG]: join(dirs.memory, "long-term"),
  };
  const dir = catalogs[name];
  if (!dir) {
    console.error(`No catalog "${name}". Catalogs: ${Object.keys(catalogs).join(", ")}`);
    process.exit(1);
  }
  if (!existsSync(dir)) {
    // Usually means the command was run as the wrong user: the catalog lives
    // under the agent's own home directory.
    console.error(
      `No ${name} catalog at ${dir}.\n` +
        `Run this as the agent's own user (the one the daemon runs as), whose ~/.sycamore holds its memory.`,
    );
    process.exit(1);
  }
  return { name, dir, dirs, toml };
}

/** Topics only: memory's dailies are transient and never pinned or summarised. */
function isTopic(entry: CatalogEntry): boolean {
  return !isDailyFileName(`${entry.slug}.md`);
}

function editOptions(ctx: CatalogContext): EntryEditOptions {
  return {
    vault: createVault(ctx.dirs.sycamore),
    prunePolicy: {
      retentionDays: ctx.toml.vault.retention_days ?? VAULT_DEFAULTS.RETENTION_DAYS,
      minKeep: ctx.toml.vault.min_keep ?? VAULT_DEFAULTS.MIN_KEEP,
    },
  };
}

/**
 * Run `work` holding the memory lock, or exit if a dream or decant holds it.
 * `work` must not call `process.exit`: that skips the release below and
 * leaves the lockfile behind. Set `process.exitCode` and return instead.
 */
async function withMemoryLock(ctx: CatalogContext, work: () => Promise<void>): Promise<void> {
  const release = await acquireProcessLock(`${ctx.dirs.data}/dream.lock`, {
    holder: LOCK_HOLDER,
  });
  if (!release) {
    console.error("Memory is locked by a dream or housekeeping run. Try again in a minute.");
    process.exit(1);
  }
  try {
    await work();
  } finally {
    release();
  }
}

async function listCommand(name: string): Promise<void> {
  const ctx = openCatalog(name);
  const entries = listCatalogEntries(ctx.dir);
  const topics = entries.filter(isTopic);
  const dailies = entries.length - topics.length;
  const pinned = topics.filter((t) => t.pinned);
  const pinnedTokens = pinned.reduce((sum, t) => sum + t.tokens, 0);

  console.log(`${ctx.name}: ${topics.length} topic(s), ${dailies} daily file(s) in ${ctx.dir}`);
  if (topics.length === 0) {
    console.log(NO_TOPICS_YET);
    return;
  }
  console.log(`pinned: ${pinned.length} (≈${pinnedTokens} tokens)\n`);
  for (const topic of topics) {
    const flag = topic.pinned ? "📌" : "  ";
    const summary = topic.summary ?? "(no summary: run `sycamore catalog reindex`)";
    console.log(
      `${flag} ${topic.slug.padEnd(40)} ≈ ${String(topic.tokens).padStart(6)}  ${summary}`,
    );
  }
}

async function showCommand(name: string, slug: string): Promise<void> {
  const ctx = openCatalog(name);
  try {
    const entry = readCatalogEntry(ctx.dir, slug);
    console.log(`${entry.title}${entry.pinned ? " (pinned)" : ""}, ≈${entry.tokens} tokens`);
    if (entry.summary) console.log(`summary: ${entry.summary}`);
    console.log(`\n${entry.body}`);
  } catch (err) {
    if (err instanceof CatalogEntryError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

async function setPinned(name: string, slug: string, isPinned: boolean): Promise<void> {
  const ctx = openCatalog(name);

  // Validate before taking the lock: exiting while holding it would leave the
  // lockfile behind and block the dream until it went stale.
  let entry: CatalogEntry;
  try {
    entry = readCatalogEntry(ctx.dir, slug);
  } catch (err) {
    if (err instanceof CatalogEntryError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  if (!isTopic(entry)) {
    console.error(`"${entry.slug}" is a daily file; only topics can be pinned.`);
    process.exit(1);
  }

  await withMemoryLock(ctx, async () => {
    const changed = setCatalogEntryFields(
      ctx.dir,
      entry.slug,
      { [CATALOG_FIELDS.pinned]: isPinned ? "true" : null },
      editOptions(ctx),
    );
    const state = isPinned ? "pinned" : "unpinned";
    console.log(changed ? `${entry.slug}: ${state}.` : `${entry.slug}: already ${state}.`);
  });
}

async function statsCommand(name: string, opts: { days: string }): Promise<void> {
  const ctx = openCatalog(name);
  const days = Number(opts.days);
  if (!Number.isInteger(days) || days < 1) {
    console.error(`--days must be a positive whole number, got "${opts.days}"`);
    process.exit(1);
  }
  const since = new Date(Date.now() - days * MILLIS_PER_DAY).toISOString();
  const db = createCliDb();
  try {
    const stats = await catalogReadStats(db, ctx.name, since);
    const topics = new Map(
      listCatalogEntries(ctx.dir)
        .filter(isTopic)
        .map((t) => [t.slug, t]),
    );

    console.log(`${ctx.name}: reads in the last ${days} day(s)\n`);
    if (stats.length === 0) {
      console.log("  no reads recorded yet.");
      return;
    }
    for (const s of stats) {
      const pin = topics.get(s.entry)?.pinned ? "📌" : "  ";
      console.log(
        `${pin} ${s.entry.padEnd(40)} ${String(s.reads).padStart(4)} read(s) in ` +
          `${String(s.conversations).padStart(3)} conversation(s), last ${s.lastReadAt.slice(0, 10)}`,
      );
    }

    const suggestions = stats.filter((s) => {
      const topic = topics.get(s.entry);
      const isWidelyUsed = s.conversations >= CATALOG_DEFAULTS.PIN_SUGGEST_MIN_CONVERSATIONS;
      return topic !== undefined && !topic.pinned && isWidelyUsed;
    });
    if (suggestions.length > 0) {
      console.log(
        `\nWorth pinning (opened in ${CATALOG_DEFAULTS.PIN_SUGGEST_MIN_CONVERSATIONS}+ conversations):`,
      );
      for (const s of suggestions) console.log(`  sycamore catalog pin ${ctx.name} ${s.entry}`);
    }
  } finally {
    await db.destroy();
  }
}

async function reindexCommand(
  name: string,
  opts: { refresh?: boolean; model?: string; dryRun?: boolean },
): Promise<void> {
  const ctx = openCatalog(name);
  const topics = listCatalogEntries(ctx.dir).filter(isTopic);
  const todo = opts.refresh ? topics : topics.filter((t) => !t.summary);
  const modelAlias = opts.model ?? ctx.toml.housekeeping.model ?? HOUSEKEEPING_DEFAULTS.MODEL_ALIAS;

  console.log(
    `${ctx.name}: ${todo.length} of ${topics.length} topic(s) to summarise (${modelAlias}), in ${ctx.dir}.`,
  );
  if (topics.length === 0) {
    console.log(NO_TOPICS_YET);
    return;
  }
  if (opts.dryRun || todo.length === 0) {
    for (const topic of todo) console.log(`  ${topic.slug}`);
    return;
  }

  const aliases = buildAliasMap(
    Object.keys(ctx.toml.aliases).length > 0 ? ctx.toml.aliases : undefined,
  );
  initProviders(ctx.toml.providers);

  await withMemoryLock(ctx, async () => {
    let failures = 0;
    for (const topic of todo) {
      try {
        const summary = await summariseEntry(topic, { aliases, modelAlias });
        setCatalogEntryFields(
          ctx.dir,
          topic.slug,
          { [CATALOG_FIELDS.title]: topic.title, [CATALOG_FIELDS.summary]: summary },
          editOptions(ctx),
        );
        console.log(`  ${topic.slug}: ${summary}`);
      } catch (err) {
        failures += 1;
        const reason = err instanceof Error ? err.message : String(err);
        console.error(`  ${topic.slug}: FAILED, ${reason}`);
      }
    }
    if (failures > 0) {
      console.error(`\n${failures} topic(s) failed; run reindex again to retry them.`);
      process.exitCode = 1;
    }
  });
}

export function registerCatalogCommands(program: Command): void {
  const cmd = program
    .command("catalog")
    .description("Inspect and maintain catalogs (long-term memory is the `memory` catalog)");

  cmd
    .command("list")
    .argument("<catalog>", "catalog name, e.g. memory")
    .description("List entries with pins, sizes and summaries")
    .action(listCommand);

  cmd
    .command("show")
    .argument("<catalog>", "catalog name")
    .argument("<entry>", "entry name")
    .description("Show one entry in full")
    .action(showCommand);

  cmd
    .command("pin")
    .argument("<catalog>", "catalog name")
    .argument("<entry>", "topic to load in full on every request")
    .description("Pin a topic (loaded in full on every request, within the pin budget)")
    .action((name: string, slug: string) => setPinned(name, slug, true));

  cmd
    .command("unpin")
    .argument("<catalog>", "catalog name")
    .argument("<entry>", "topic to return to the index")
    .description("Unpin a topic")
    .action((name: string, slug: string) => setPinned(name, slug, false));

  cmd
    .command("stats")
    .argument("<catalog>", "catalog name")
    .option("--days <n>", "window in days", String(CATALOG_DEFAULTS.STATS_WINDOW_DAYS))
    .description("Read counts per entry, and topics worth pinning")
    .action(statsCommand);

  cmd
    .command("reindex")
    .argument("<catalog>", "catalog name")
    .option("--refresh", "rewrite every summary, not just missing ones")
    .option("--model <alias>", "model alias for the summaries (default: [housekeeping].model)")
    .option("--dry-run", "list what would be summarised, without calling a model")
    .description("Write one-line index summaries (one small model call per topic)")
    .action(reindexCommand);
}
