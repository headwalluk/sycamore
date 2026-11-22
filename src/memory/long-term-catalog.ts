/**
 * Long-term memory as a catalog (M49).
 *
 * Long-term memory used to be injected whole: every topic file and every daily
 * in every request (about 107k of a 171k-token request on Zee, growing without
 * limit). Now it's a catalog. Each request gets:
 *
 *   - an **index**: one line per topic (title, summary, size);
 *   - **pinned topics** in full, most-read first, within a token budget;
 *   - **recent dailies** (the last few days) in full;
 *   - older dailies the decant hasn't filed yet, as **index entries**, so
 *     nothing drops out of sight while a backlog drains.
 *
 * Everything else the agent opens on demand with `catalog_read`. Every read is
 * counted, which is what pinning is decided on. The block changes only when
 * the dream or housekeeping writes, so it stays inside the prompt cache.
 *
 * Policy for this catalog: the model may read it, never write it. Writes come
 * from the dream and the decant only (security rule 3).
 */

import { log } from "../lib/log.js";
import { MEMORY_DEFAULTS } from "../constants.js";
import {
  CATALOG_READ_TOOL,
  listCatalogEntries,
  renderIndexLine,
  type CatalogEntry,
} from "../catalog/catalog.js";

/** The memory catalog's name, as passed to `catalog_read` and stored with reads. */
export const MEMORY_CATALOG = "memory";

/** The dream writes one daily per night, named `<iso-timestamp>-dream.md`. */
export const DAILY_FILE_SUFFIX = "-dream.md";

/**
 * Core housekeeping (M49 phase 3) hands demoted core material to the decant as
 * a daily-style file, `<iso-timestamp>-core-demotion-dream.md`. It's filed like
 * a daily but is never loaded in full as a "recent" one: it's material that
 * just left the per-request context, so loading it back would undo the move.
 */
export const CORE_DEMOTION_FILE_SUFFIX = "-core-demotion-dream.md";

/** The leading ISO timestamp of a daily's slug, with `-` standing in for `:` and `.`. */
const DAILY_TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/;

/** How much of a daily's topic headings to show in its index line. */
const DAILY_SUMMARY_MAX_CHARS = 160;

const MILLIS_PER_DAY = 24 * 60 * 60 * 1000;

export interface LongTermCatalogConfig {
  /** Estimated tokens of pinned topics to load in full. */
  pinBudgetTokens: number;
  /** Dailies from the last this-many days are loaded in full. */
  recentDailiesDays: number;
}

export const DEFAULT_LONG_TERM_CATALOG_CONFIG: LongTermCatalogConfig = {
  pinBudgetTokens: MEMORY_DEFAULTS.LONG_TERM_PIN_BUDGET_TOKENS,
  recentDailiesDays: MEMORY_DEFAULTS.LONG_TERM_RECENT_DAILIES_DAYS,
};

export interface LongTermContext {
  /** The rendered block, or "" when long-term memory is empty. */
  text: string;
  topics: number;
  pinnedLoaded: string[];
  /** Pinned topics that didn't fit the budget and were listed instead. */
  pinnedOverBudget: string[];
  recentDailies: string[];
  olderDailies: string[];
}

/** Whether a long-term filename is a dream daily rather than a topic. */
export function isDailyFileName(fileName: string): boolean {
  return fileName.endsWith(DAILY_FILE_SUFFIX);
}

/** Whether a long-term filename is core material waiting to be decanted. */
export function isCoreDemotionFileName(fileName: string): boolean {
  return fileName.endsWith(CORE_DEMOTION_FILE_SUFFIX);
}

/** The time a daily was written, from its slug. Undefined if the slug doesn't carry one. */
export function dailyTimestamp(slug: string): Date | undefined {
  const match = slug.match(DAILY_TIMESTAMP_PATTERN);
  if (!match) return undefined;
  const [, date, hours, minutes, seconds, millis] = match;
  const parsed = new Date(`${date}T${hours}:${minutes}:${seconds}.${millis}Z`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * A daily's index description: its date and the topics it covers, taken from
 * its `### Topic` headings. No model call needed.
 */
function describeDaily(entry: CatalogEntry): CatalogEntry {
  const date = dailyTimestamp(entry.slug)?.toISOString().slice(0, 10) ?? entry.slug;
  const headings = [...entry.body.matchAll(/^###\s+(.+)$/gm)].map((m) => m[1].trim());
  let covers = headings.join("; ");
  if (covers.length > DAILY_SUMMARY_MAX_CHARS) {
    covers = `${covers.slice(0, DAILY_SUMMARY_MAX_CHARS).trimEnd()}…`;
  }
  return {
    ...entry,
    title: `Daily notes, ${date}, not yet filed into topics`,
    summary: covers.length > 0 ? `covers ${covers}` : undefined,
  };
}

/**
 * Split pinned topics into those loaded in full and those over budget. Most-read
 * first (then by slug), so when the budget runs out it's the least-used pins
 * that fall back to an index line.
 */
function selectPinned(
  pinned: CatalogEntry[],
  budget: number,
  readCounts: ReadonlyMap<string, number>,
): { loaded: CatalogEntry[]; overBudget: CatalogEntry[] } {
  const ordered = [...pinned].sort((a, b) => {
    const byReads = (readCounts.get(b.slug) ?? 0) - (readCounts.get(a.slug) ?? 0);
    return byReads !== 0 ? byReads : a.slug.localeCompare(b.slug);
  });

  const loaded: CatalogEntry[] = [];
  const overBudget: CatalogEntry[] = [];
  let used = 0;
  for (const entry of ordered) {
    const fits = used + entry.tokens <= budget;
    if (fits) {
      loaded.push(entry);
      used += entry.tokens;
    } else {
      overBudget.push(entry);
    }
  }
  return { loaded, overBudget };
}

/** The instructions at the top of the block: what this is and how to use it. */
function renderPreamble(recentDailiesDays: number): string {
  return [
    "# Long-term memory",
    "",
    "Your long-term memory is a catalog of topic files, built from your past conversations. " +
      "The index below lists every topic with a one-line summary. When a conversation touches " +
      `a topic, open it with the \`${CATALOG_READ_TOOL}\` tool (catalog "${MEMORY_CATALOG}", ` +
      "entry = the name in backticks) before relying on what it says: the summary is a pointer, " +
      "not the facts. If you can't find something you expect to know, check the index again.",
    "",
    `Pinned topics are included in full further down, and so are your daily notes from the last ${recentDailiesDays} day(s). ` +
      "You can't edit this memory directly; it's updated from your conversations overnight.",
  ].join("\n");
}

/**
 * Build the long-term memory block for a request. `readCounts` (entry → reads)
 * orders the pinned topics; pass an empty map when counts aren't available.
 */
export function buildLongTermContext(
  dir: string,
  config: LongTermCatalogConfig,
  readCounts: ReadonlyMap<string, number> = new Map(),
  now: Date = new Date(),
): LongTermContext {
  const entries = listCatalogEntries(dir);
  const topics = entries.filter((e) => !isDailyFileName(`${e.slug}.md`));
  const dailies = entries.filter((e) => isDailyFileName(`${e.slug}.md`));

  const context: LongTermContext = {
    text: "",
    topics: topics.length,
    pinnedLoaded: [],
    pinnedOverBudget: [],
    recentDailies: [],
    olderDailies: [],
  };
  if (topics.length === 0 && dailies.length === 0) return context;

  const cutoff = now.getTime() - config.recentDailiesDays * MILLIS_PER_DAY;
  const recent = dailies.filter((d) => {
    const isDemotion = isCoreDemotionFileName(`${d.slug}.md`);
    const isRecent = (dailyTimestamp(d.slug)?.getTime() ?? 0) >= cutoff;
    return isRecent && !isDemotion;
  });
  const older = dailies.filter((d) => !recent.includes(d)).map(describeDaily);

  const { loaded, overBudget } = selectPinned(
    topics.filter((t) => t.pinned),
    config.pinBudgetTokens,
    readCounts,
  );
  if (overBudget.length > 0) {
    log.warn("long-term memory: pinned topics exceed the pin budget, listing the rest instead", {
      budgetTokens: config.pinBudgetTokens,
      listedInstead: overBudget.map((e) => e.slug),
    });
  }
  const loadedSlugs = new Set(loaded.map((e) => e.slug));

  const sections: string[] = [renderPreamble(config.recentDailiesDays), "", "## Index", ""];
  for (const topic of topics) {
    const line = renderIndexLine(topic);
    sections.push(loadedSlugs.has(topic.slug) ? `${line} | pinned, included below` : line);
  }
  if (older.length > 0) {
    sections.push("", "### Daily notes not yet filed into topics", "");
    sections.push(...older.map(renderIndexLine));
  }

  if (loaded.length > 0) {
    // Rendered in slug order, not read order: read counts change during the
    // day, and reordering would change the block and miss the prompt cache.
    sections.push("", "## Pinned topics");
    const bySlug = [...loaded].sort((a, b) => a.slug.localeCompare(b.slug));
    for (const topic of bySlug) {
      sections.push("", `<!-- ${topic.slug} -->`, topic.body);
    }
  }

  if (recent.length > 0) {
    sections.push("", "## Recent daily notes");
    for (const daily of recent) {
      sections.push("", `<!-- ${daily.slug} -->`, daily.body);
    }
  }

  context.text = sections.join("\n").trim();
  context.pinnedLoaded = loaded.map((e) => e.slug);
  context.pinnedOverBudget = overBudget.map((e) => e.slug);
  context.recentDailies = recent.map((e) => e.slug);
  context.olderDailies = older.map((e) => e.slug);
  return context;
}

/**
 * Long-term memory as the dream sees it (M49): the topic index, older dailies'
 * index lines, and recent dailies in full. The dream used to get every
 * long-term file, which grew without limit (about 93k tokens on Zee). It only
 * needs to know what's already recorded well enough not to restate it; the
 * decant's per-topic merge deduplicates the facts themselves.
 */
export function renderLongTermForDream(
  dir: string,
  config: LongTermCatalogConfig,
  now: Date = new Date(),
): string {
  const entries = listCatalogEntries(dir);
  const topics = entries.filter((e) => !isDailyFileName(`${e.slug}.md`));
  const dailies = entries.filter((e) => isDailyFileName(`${e.slug}.md`));
  if (topics.length === 0 && dailies.length === 0) {
    return "(empty: no long-term memories yet)";
  }

  const cutoff = now.getTime() - config.recentDailiesDays * MILLIS_PER_DAY;
  const recent = dailies.filter((d) => (dailyTimestamp(d.slug)?.getTime() ?? 0) >= cutoff);
  const older = dailies.filter((d) => !recent.includes(d)).map(describeDaily);

  const lines: string[] = ["### Topics already in long-term memory", ""];
  lines.push(...(topics.length > 0 ? topics.map(renderIndexLine) : ["(none yet)"]));
  if (older.length > 0) {
    lines.push("", "### Daily notes not yet filed into topics", "", ...older.map(renderIndexLine));
  }
  if (recent.length > 0) {
    lines.push("", "### Recent daily notes, in full");
    for (const daily of recent) lines.push("", daily.body);
  }
  return lines.join("\n");
}
