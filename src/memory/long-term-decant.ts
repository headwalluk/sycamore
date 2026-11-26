/**
 * Long-term memory decant (M49): filing dailies into topics, one topic at a time.
 *
 * The dream writes one dated daily per night (`<iso>-dream.md`, `### Topic`
 * sections of bullets). The decant files those sections into the topic library.
 * It replaces the M42.3 rollup, which showed the model the whole library and
 * asked for every touched topic back in full. That grew with the library until
 * it couldn't fit its output even for a single daily (Zee, 2026-09-26: 48,905
 * tokens in, over 16,384 out). Here no call ever sees the whole library:
 *
 *   1. **Route** (one call per daily): the topic *index* plus the daily's
 *      numbered sections in, a small JSON routing table out. Each section goes
 *      to an existing topic, a new topic, `misc`, or is dropped as log-noise.
 *   2. **Merge** (one call per target topic): that one topic file plus the
 *      sections routed to it in, the merged file (or a split into two or more
 *      files, when it would pass `topicMaxTokens`) out, each with a title and a
 *      one-line summary in its frontmatter for the catalog index.
 *
 * Both calls are bounded by one daily or one topic, however large the library.
 *
 * **The daily is its own progress record.** Each section is removed from the
 * daily once it has been merged (or dropped), and the daily is deleted when
 * none are left. A merge that fails leaves its sections in place for the next
 * run, so a partly-filed daily simply resumes. Every write and delete is
 * snapshotted into the vault first.
 *
 * **Guards.** A merge must return the topic under its own name; a new topic
 * mustn't collide with another existing one; and a merge that shrinks an
 * existing topic below `MERGE_MIN_RETAINED_RATIO` of its size is rejected,
 * since adding notes should never halve a topic. Truncated replies are never
 * used. The operator's `pinned` flag always survives a merge.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Knex } from "knex";

import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { log } from "../lib/log.js";
import { acquireProcessLock } from "../lib/process-lock.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider, type ModelProvider } from "../providers/base.js";
import type { CanonicalRequest, StopReason } from "../providers/types.js";
import { THINKING_MODES } from "../providers/thinking.js";
import type { PrunePolicy, Vault } from "../vault/index.js";
import { CATALOG_FIELDS, listCatalogEntries, renderIndexLine } from "../catalog/catalog.js";
import { parseFrontmatter, renderFrontmatter } from "../catalog/frontmatter.js";
import { loadConsolidationPrompt } from "./consolidation-prompt.js";
import { DAILY_FILE_SUFFIX, isCoreDemotionFileName, isDailyFileName } from "./long-term-catalog.js";
import { estimateTokens } from "./token-estimator.js";

const ROUTE_PROMPT_FILE = "memory-decant-route-prompt.md";
const MERGE_PROMPT_FILE = "memory-decant-merge-prompt.md";
const SPLIT_PROMPT_FILE = "memory-decant-split-prompt.md";

/** State lives in `memory_strategy_state`, global scope (observability only). */
const STATE_SCOPE_KIND = "global";
const STATE_SCOPE_ID = "long-term-decant";

const MARKDOWN_EXTENSION = ".md";

/** A topic slug the decant may write: lowercase letters, digits and hyphens. */
const TOPIC_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** The catch-all topic for one-off facts. */
export const MISC_TOPIC = "misc";

/**
 * A merge that returns less than this fraction of the existing topic's size is
 * rejected: merging notes in should never halve a topic, so the model has
 * dropped content. The vault is the backstop; this catches the obvious case.
 */
export const MERGE_MIN_RETAINED_RATIO = 0.5;

/** Rough words per estimated token, for telling the model its size limit in words. */
const WORDS_PER_TOKEN = 0.65;

/** Output budget for a routing reply (a small JSON table). */
const ROUTE_MAX_TOKENS = 4096;

/** Heading given to text that appears before a daily's first `###` section. */
const UNTITLED_SECTION = "(untitled notes)";

/**
 * A topic whose size (plus any notes about to be merged into it) passes this
 * multiple of `topicMaxTokens` is split before anything more is merged in.
 * The cap used to be only an instruction in the merge prompt, which the model
 * rarely acted on: on Zee `larkspur` reached 3.4 times the cap, and a full
 * rewrite of it no longer fitted in 16,384 output tokens, so it could never be
 * merged again.
 */
export const SPLIT_THRESHOLD_RATIO = 1.5;

/** At most this many oversized topics are split at the start of each run. */
export const MAX_PROACTIVE_SPLITS_PER_RUN = 3;

/** A block of an oversized topic bigger than this share of the cap is cut into parts. */
const SPLIT_BLOCK_MAX_RATIO = 0.8;

/** Output budget for a split plan: a small JSON object, never the topic's text. */
const SPLIT_MAX_TOKENS = 4096;

/** A daily that fails this many runs in a row is set aside until the operator retries it. */
export const MAX_DAILY_FAILED_RUNS = 3;

/** State row holding failed-run counts per daily. */
const FAILURES_SCOPE_ID = "long-term-decant-failures";

// ── Types ────────────────────────────────────────────────────────

export interface LongTermDecantConfig {
  modelAlias: string;
  temperature: number;
  /** Output budget for one merge call. */
  maxTokens: number;
  /** Keep roughly this many dailies unfiled; a run fires only when there are more. */
  maxDailyFiles: number;
  /** How many of the oldest dailies one run files. */
  decantBatchSize: number;
  /** A `misc.md` subsection past this many bullets should become its own topic. */
  miscPromoteBullets: number;
  /** A merged topic past this many estimated tokens is split. */
  topicMaxTokens: number;
}

export interface LongTermDecantDeps {
  /** Observability store (`memory_strategy_state`). Omit for offline validation. */
  db?: Knex;
  aliases: AliasMap;
  strategyName: string;
  /** The `long-term/` directory (dailies and topics together). */
  longTermDir: string;
  /** Snapshots before every write and delete. Omit only for throwaway copies. */
  vault?: Vault;
  prunePolicy?: PrunePolicy;
  /** Shared dream/housekeeping lockfile. Absent → no locking (tests). */
  lockfilePath?: string;
  lockWaitMs?: number;
  lockStaleMs?: number;
}

export type LongTermDecantStatus =
  | "decanted" // every selected daily was fully filed and deleted
  | "partial" // some sections couldn't be merged; they stay in their dailies for next run
  | "skipped-ineligible" // not more than maxDailyFiles dailies waiting
  | "not-found" // no long-term directory
  | "error"; // provider missing, or no daily could be routed at all

export interface LongTermDecantOutcome {
  status: LongTermDecantStatus;
  /** Dailies fully filed and deleted this run. */
  dailiesConsumed: string[];
  /** Topic files created or rewritten this run. */
  topicsWritten: string[];
  sectionsMerged: number;
  sectionsDropped: number;
  /** Sections left in their dailies: routing or a merge failed, or the merge waits on a split. */
  sectionsLeft: number;
  /** Oversized topics split this run (the original names). */
  topicsSplit: string[];
  /** Dailies set aside after repeated failures, excluded until retried. */
  dailiesSetAside: string[];
  /** Dailies still waiting after this run. */
  dailiesRemaining: number;
  detail?: string;
}

export interface LongTermDecantResult {
  lockHeld: boolean;
  outcome: LongTermDecantOutcome;
  durationMs: number;
}

export interface DailySection {
  heading: string;
  /** The section's text, heading line included. */
  text: string;
}

export type SectionRoute =
  | { section: number; topic: string }
  | { section: number; newTopic: { slug: string; title: string } }
  | { section: number; drop: string };

// ── Pure helpers (unit-tested without a model) ───────────────────

/** A topic filename: any `.md` in long-term that isn't a daily. */
export function isTopicFile(name: string): boolean {
  return name.endsWith(MARKDOWN_EXTENSION) && !isDailyFileName(name);
}

/**
 * Choose this run's dailies: when more than `maxDailyFiles` are waiting, the
 * oldest `decantBatchSize` (names sort chronologically). `force` takes a batch
 * even inside the keep window, and so do core demotion files: they aren't raw
 * notes worth keeping around, just core material waiting for a topic. For the
 * same reason they don't count towards the window, or a large core run would
 * push the agent's recent dailies out with them.
 */
export function selectBatch(
  names: string[],
  maxDailyFiles: number,
  decantBatchSize: number,
  opts: { force?: boolean; exclude?: ReadonlySet<string> } = {},
): { batch: string[]; remaining: number; dailyCount: number } {
  const dailies = names.filter(isDailyFileName).sort();
  const dailyCount = dailies.length;
  const plainDailyCount = dailies.filter((name) => !isCoreDemotionFileName(name)).length;
  const eligible = opts.exclude ? dailies.filter((d) => !opts.exclude?.has(d)) : dailies;
  const isInsideKeepWindow = !opts.force && plainDailyCount <= maxDailyFiles;
  const candidates = isInsideKeepWindow ? eligible.filter(isCoreDemotionFileName) : eligible;
  const batch = candidates.slice(0, decantBatchSize);
  return { batch, remaining: dailyCount - batch.length, dailyCount };
}

/** Split a daily into its `### ` sections. Text before the first heading is its own section. */
export function splitDailySections(content: string): DailySection[] {
  const sections: DailySection[] = [];
  let current: string[] = [];
  let heading = UNTITLED_SECTION;

  const flush = (): void => {
    const text = current.join("\n").trim();
    if (text.length > 0) sections.push({ heading, text });
  };

  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("### ")) {
      flush();
      heading = line.slice(4).trim();
      current = [line];
    } else {
      current.push(line);
    }
  }
  flush();
  return sections;
}

/** A model-supplied topic name, normalised to a safe slug, or null if unusable. */
export function sanitiseTopicSlug(raw: string): string | null {
  const slug = raw.trim().replace(/^`|`$/g, "").replace(/\.md$/i, "").toLowerCase();
  if (!TOPIC_SLUG_PATTERN.test(slug)) return null;
  if (slug.endsWith(DAILY_FILE_SUFFIX.replace(MARKDOWN_EXTENSION, ""))) return null;
  return slug;
}

/**
 * Parse the routing reply into one route per section. Throws if the reply
 * isn't the expected JSON, or doesn't cover every section exactly once, so a
 * bad routing never files anything.
 */
export function parseRoutes(text: string, sectionCount: number): SectionRoute[] {
  const match = text.match(/<<<ROUTES>>>\s*([\s\S]*?)\s*<<<END>>>/);
  const json = (match ? match[1] : text).trim();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    throw new Error(`routing reply isn't valid JSON: ${(err as Error).message}`, { cause: err });
  }
  if (!Array.isArray(raw)) throw new Error("routing reply isn't a JSON array");

  const routes = new Map<number, SectionRoute>();
  for (const item of raw as Record<string, unknown>[]) {
    const section = item.section;
    if (typeof section !== "number" || section < 1 || section > sectionCount) {
      throw new Error(`routing reply names section ${String(section)} of ${sectionCount}`);
    }
    if (routes.has(section)) throw new Error(`routing reply routes section ${section} twice`);

    if (typeof item.topic === "string") {
      const slug = sanitiseTopicSlug(item.topic);
      if (!slug) throw new Error(`routing reply has an unusable topic name "${item.topic}"`);
      routes.set(section, { section, topic: slug });
    } else if (item.new_topic && typeof item.new_topic === "object") {
      const proposed = item.new_topic as Record<string, unknown>;
      const slug = typeof proposed.slug === "string" ? sanitiseTopicSlug(proposed.slug) : null;
      const title = typeof proposed.title === "string" ? proposed.title.trim() : "";
      if (!slug || title.length === 0) {
        throw new Error(`routing reply has an unusable new topic for section ${section}`);
      }
      routes.set(section, { section, newTopic: { slug, title } });
    } else if (typeof item.drop === "string") {
      routes.set(section, { section, drop: item.drop });
    } else {
      throw new Error(`routing reply gives no destination for section ${section}`);
    }
  }
  if (routes.size !== sectionCount) {
    throw new Error(`routing reply covers ${routes.size} of ${sectionCount} sections`);
  }
  return [...routes.values()].sort((a, b) => a.section - b.section);
}

/** Longest identifier list logged per merge, so a big drop stays readable. */
const DROPPED_IDENTIFIERS_LOG_LIMIT = 20;

/**
 * Specific identifiers in `text`: `code spans`, URLs and email addresses. Used
 * only to report what a merge dropped, never to block it: dropping superseded
 * specifics is part of the job (Zee's first real run removed retired task-era
 * process details), but it should be visible.
 */
function extractIdentifiers(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text.matchAll(/`([^`\n]{3,80})`/g)) found.add(m[1]);
  for (const m of text.matchAll(/https?:\/\/[^\s)>`]+/g)) found.add(m[0]);
  for (const m of text.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)) found.add(m[0]);
  return found;
}

/** Identifiers in `before` that appear nowhere in `after`. Exported for tests. */
export function droppedIdentifiers(before: string, after: string): string[] {
  const kept = after;
  return [...extractIdentifiers(before)].filter((id) => !kept.includes(id)).sort();
}

export interface TopicBlock {
  heading: string;
  text: string;
}

/**
 * Cut a topic's body into blocks for a split plan: one per `##`/`###` section,
 * plus any introduction before the first. The H1 is dropped (each resulting
 * file gets its own). A block bigger than `maxBlockTokens` is cut on line
 * boundaries into parts, so a topic with no sub-headings can still be split.
 */
export function splitTopicIntoBlocks(body: string, maxBlockTokens: number): TopicBlock[] {
  const sections: TopicBlock[] = [];
  let heading = "(introduction)";
  let lines: string[] = [];
  const flush = (): void => {
    const text = lines.join("\n").trim();
    if (text.length > 0) sections.push({ heading, text });
  };
  for (const line of body.split(/\r?\n/)) {
    if (/^#\s/.test(line)) continue; // the H1
    if (/^#{2,3}\s/.test(line)) {
      flush();
      heading = line.replace(/^#{2,3}\s+/, "").trim();
      lines = [line];
    } else {
      lines.push(line);
    }
  }
  flush();

  const blocks: TopicBlock[] = [];
  for (const section of sections) {
    if (estimateTokens(section.text) <= maxBlockTokens) {
      blocks.push(section);
      continue;
    }
    let part: string[] = [];
    let partNumber = 1;
    const pushPart = (): void => {
      if (part.length === 0) return;
      const text = part.join("\n").trim();
      const continued = partNumber > 1 ? `### ${section.heading} (continued)\n` : "";
      blocks.push({ heading: `${section.heading} (part ${partNumber})`, text: continued + text });
      partNumber += 1;
      part = [];
    };
    for (const line of section.text.split("\n")) {
      part.push(line);
      if (estimateTokens(part.join("\n")) > maxBlockTokens) {
        const overflow = part.pop();
        pushPart();
        if (overflow !== undefined) part.push(overflow);
      }
    }
    pushPart();
  }
  return blocks;
}

export interface SplitPlanFile {
  slug: string;
  title: string;
  summary: string;
  blocks: number[];
}

export interface SplitPlan {
  keep: Omit<SplitPlanFile, "slug">;
  new: SplitPlanFile[];
}

/**
 * Parse and validate a split plan. Every block must be assigned exactly once,
 * the original must keep at least one, there must be at least one new topic,
 * and new names must be valid, distinct, and not already taken. Throws
 * otherwise, so a bad plan changes nothing.
 */
export function parseSplitPlan(
  text: string,
  blockCount: number,
  originalSlug: string,
  takenSlugs: ReadonlySet<string>,
): SplitPlan {
  const match = text.match(/<<<SPLIT>>>\s*([\s\S]*?)\s*<<<END>>>/);
  let raw: unknown;
  try {
    raw = JSON.parse((match ? match[1] : text).trim());
  } catch (err) {
    throw new Error(`split plan isn't valid JSON: ${(err as Error).message}`, { cause: err });
  }
  const plan = raw as { keep?: Record<string, unknown>; new?: Record<string, unknown>[] };
  if (!plan.keep || !Array.isArray(plan.new) || plan.new.length === 0) {
    throw new Error("split plan needs a `keep` entry and at least one `new` topic");
  }

  const seen = new Set<number>();
  const takeBlocks = (value: unknown, label: string): number[] => {
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error(`split plan gives ${label} no blocks`);
    }
    for (const n of value) {
      if (typeof n !== "number" || n < 1 || n > blockCount) {
        throw new Error(`split plan names block ${String(n)} of ${blockCount}`);
      }
      if (seen.has(n)) throw new Error(`split plan assigns block ${n} twice`);
      seen.add(n);
    }
    return value as number[];
  };
  const requireText = (value: unknown, label: string): string => {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(
        `split plan gives ${label} no ${label.includes("title") ? "title" : "summary"}`,
      );
    }
    return value.replace(/\s+/g, " ").trim();
  };

  const keep = {
    title: requireText(plan.keep.title, "the original's title"),
    summary: requireText(plan.keep.summary, "the original's summary"),
    blocks: takeBlocks(plan.keep.blocks, "the original"),
  };
  const newSlugs = new Set<string>();
  const files: SplitPlanFile[] = plan.new.map((file) => {
    const slug = typeof file.slug === "string" ? sanitiseTopicSlug(file.slug) : null;
    if (!slug) throw new Error(`split plan has an unusable topic name "${String(file.slug)}"`);
    if (slug === originalSlug || takenSlugs.has(slug) || newSlugs.has(slug)) {
      throw new Error(`split plan's new topic "${slug}" is already taken`);
    }
    newSlugs.add(slug);
    return {
      slug,
      title: requireText(file.title, `${slug}'s title`),
      summary: requireText(file.summary, `${slug}'s summary`),
      blocks: takeBlocks(file.blocks, slug),
    };
  });
  if (seen.size !== blockCount) {
    throw new Error(`split plan assigns ${seen.size} of ${blockCount} blocks`);
  }
  return { keep, new: files };
}

/** Split a merge reply into its `<<<FILE: slug>>>` blocks. */
export function parseMergeFiles(text: string): { slug: string; content: string }[] {
  const files: { slug: string; content: string }[] = [];
  const pattern = /<<<FILE:\s*([^>]+?)>>>\s*([\s\S]*?)\s*<<<END>>>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    files.push({ slug: match[1].trim(), content: match[2].trim() });
  }
  return files;
}

// ── Model calls ──────────────────────────────────────────────────

interface ModelReply {
  text: string;
  stopReason: StopReason | null;
  outputTokens: number;
}

async function callModel(provider: ModelProvider, request: CanonicalRequest): Promise<ModelReply> {
  const response = await provider.send(request);
  return {
    text: response.content
      .filter((block) => block.type === "text")
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n"),
    stopReason: response.stopReason,
    outputTokens: response.usage.outputTokens,
  };
}

// ── Filing one daily ─────────────────────────────────────────────

interface Resolved {
  provider: ModelProvider;
  target: CanonicalRequest["target"];
}

interface DailyResult {
  consumed: boolean;
  topicsWritten: string[];
  topicsSplit: string[];
  merged: number;
  dropped: number;
  left: number;
  routed: boolean;
  /** Routing failed, or a merge or split was rejected. Deferring after a split isn't a failure. */
  failed: boolean;
}

/** The names of every topic file in the library. */
function topicSlugs(longTermDir: string): Set<string> {
  return new Set(
    readdirSync(longTermDir)
      .filter(isTopicFile)
      .map((name) => name.slice(0, -MARKDOWN_EXTENSION.length)),
  );
}

/** Estimated tokens of a topic's body (frontmatter excluded), or 0 if it doesn't exist. */
function topicTokens(longTermDir: string, slug: string): number {
  const path = join(longTermDir, `${slug}${MARKDOWN_EXTENSION}`);
  if (!existsSync(path)) return 0;
  return estimateTokens(parseFrontmatter(readFileSync(path, "utf-8"), path).body);
}

/**
 * Split an oversized topic by plan: the model sees the topic cut into
 * numbered blocks and returns only which blocks stay and which move to new
 * topics (with titles and summaries). The code moves the text. The reply is
 * a small JSON object however large the topic, so a topic too big to rewrite
 * can still always be split. Returns the files written; throws on a bad plan,
 * changing nothing.
 */
async function splitTopic(
  deps: LongTermDecantDeps,
  config: LongTermDecantConfig,
  resolved: Resolved,
  slug: string,
): Promise<string[]> {
  const path = join(deps.longTermDir, `${slug}${MARKDOWN_EXTENSION}`);
  const raw = readFileSync(path, "utf-8");
  const { fields, body } = parseFrontmatter(raw, path);
  const blocks = splitTopicIntoBlocks(
    body,
    Math.floor(config.topicMaxTokens * SPLIT_BLOCK_MAX_RATIO),
  );
  if (blocks.length < 2)
    throw new Error(`"${slug}" has only one block, so there's nothing to split`);

  const numbered = blocks
    .map((b, i) => `----- BLOCK ${i + 1} (≈${estimateTokens(b.text)} tokens) -----\n${b.text}`)
    .join("\n\n");
  const prompt = loadConsolidationPrompt(deps.strategyName, SPLIT_PROMPT_FILE, {
    topic_slug: slug,
    topic_max_words: String(Math.round(config.topicMaxTokens * WORDS_PER_TOKEN)),
  }).replace(/\{\{blocks\}\}/g, () => numbered);

  const reply = await callModel(resolved.provider, {
    target: resolved.target,
    system: [{ text: prompt }],
    messages: [{ role: "user", content: "Plan the split now. Output only the SPLIT block." }],
    tools: [],
    maxTokens: SPLIT_MAX_TOKENS,
    temperature: config.temperature,
    thinking: THINKING_MODES.minimal,
  });
  if (reply.stopReason === "max_tokens") {
    throw new Error(`split plan was cut off at ${SPLIT_MAX_TOKENS} tokens`);
  }
  const taken = topicSlugs(deps.longTermDir);
  taken.delete(slug);
  const plan = parseSplitPlan(reply.text, blocks.length, slug, taken);

  const today = new Date().toISOString().slice(0, 10);
  const assemble = (title: string, numbers: number[]): string =>
    [`# ${title}`, ...numbers.sort((a, b) => a - b).map((n) => blocks[n - 1].text)].join("\n\n");

  const planned = [
    {
      slug,
      content: renderFrontmatter(
        { ...fields, title: plan.keep.title, summary: plan.keep.summary, updated: today },
        assemble(plan.keep.title, plan.keep.blocks),
      ),
    },
    ...plan.new.map((file) => ({
      slug: file.slug,
      content: renderFrontmatter(
        { title: file.title, summary: file.summary, updated: today },
        assemble(file.title, file.blocks),
      ),
    })),
  ];

  // New files first, then the original, so an interruption never loses text.
  const written: string[] = [];
  for (const file of [...planned.slice(1), planned[0]]) {
    const filePath = join(deps.longTermDir, `${file.slug}${MARKDOWN_EXTENSION}`);
    backupOrThrow(deps, filePath);
    atomicWriteFileSync(filePath, file.content);
    pruneAfterWrite(deps, filePath);
    written.push(`${file.slug}${MARKDOWN_EXTENSION}`);
  }
  log.info("long-term decant: split an oversized topic", {
    topic: slug,
    beforeTokens: estimateTokens(body),
    into: planned.map(
      (f) => `${f.slug} (≈${estimateTokens(parseFrontmatter(f.content, f.slug).body)})`,
    ),
  });
  return written;
}

/** The index text the router sees: every topic, one line each. */
function renderTopicIndex(longTermDir: string): string {
  const topics = listCatalogEntries(longTermDir, isTopicFile);
  if (topics.length === 0) return "(no topics yet: create them as needed)";
  return topics.map(renderIndexLine).join("\n");
}

function backupOrThrow(deps: LongTermDecantDeps, path: string): void {
  if (deps.vault && existsSync(path)) deps.vault.backup(path);
}

function pruneAfterWrite(deps: LongTermDecantDeps, path: string): void {
  if (deps.vault && deps.prunePolicy) deps.vault.prune(path, deps.prunePolicy);
}

/** Rewrite a daily without the given section numbers, or delete it when none are left. */
function removeSections(
  deps: LongTermDecantDeps,
  dailyPath: string,
  sections: DailySection[],
  done: ReadonlySet<number>,
): boolean {
  const left = sections.filter((unusedValue, index) => !done.has(index + 1));
  backupOrThrow(deps, dailyPath);
  if (left.length === 0) {
    unlinkSync(dailyPath);
    pruneAfterWrite(deps, dailyPath);
    return true;
  }
  atomicWriteFileSync(dailyPath, `${left.map((s) => s.text).join("\n\n")}\n`);
  pruneAfterWrite(deps, dailyPath);
  return false;
}

/**
 * Merge the given sections into one topic (existing or new). Returns the topic
 * files written, or throws with the reason the merge was rejected.
 */
async function mergeIntoTopic(
  deps: LongTermDecantDeps,
  config: LongTermDecantConfig,
  resolved: Resolved,
  slug: string,
  newTitle: string | undefined,
  sections: DailySection[],
): Promise<string[]> {
  const topicPath = join(deps.longTermDir, `${slug}${MARKDOWN_EXTENSION}`);
  const exists = existsSync(topicPath);
  const existingRaw = exists ? readFileSync(topicPath, "utf-8") : "";
  const existing = parseFrontmatter(existingRaw, topicPath);

  const topicFile = exists
    ? existingRaw.trim()
    : `(a new topic: "${newTitle ?? slug}". Nothing is filed under it yet.)`;
  const newNotes = sections.map((s) => s.text).join("\n\n");
  const topicMaxWords = Math.round(config.topicMaxTokens * WORDS_PER_TOKEN);
  let prompt = loadConsolidationPrompt(deps.strategyName, MERGE_PROMPT_FILE, {
    topic_slug: slug,
    topic_max_words: String(topicMaxWords),
  });
  prompt = prompt
    .replace(/\{\{topic_file\}\}/g, () => topicFile)
    .replace(/\{\{new_notes\}\}/g, () => newNotes);
  if (slug === MISC_TOPIC) {
    prompt +=
      `\n\nThis is the \`${MISC_TOPIC}\` topic for one-off facts. If a \`##\` subsection ` +
      `grows past ${config.miscPromoteBullets} bullets, split it into its own topic file.`;
  }

  const reply = await callModel(resolved.provider, {
    target: resolved.target,
    system: [{ text: prompt }],
    messages: [{ role: "user", content: "Merge now. Output only the FILE blocks." }],
    tools: [],
    maxTokens: config.maxTokens,
    temperature: config.temperature,
    thinking: THINKING_MODES.minimal,
  });
  if (reply.stopReason === "max_tokens") {
    throw new Error(`merge reply was cut off at ${config.maxTokens} tokens`);
  }

  const files = parseMergeFiles(reply.text);
  if (files.length === 0) throw new Error("merge reply had no FILE blocks");

  const existingTopics = new Set(
    readdirSync(deps.longTermDir)
      .filter(isTopicFile)
      .map((name) => name.slice(0, -MARKDOWN_EXTENSION.length)),
  );
  const planned: { slug: string; path: string; content: string }[] = [];
  for (const file of files) {
    const fileSlug = sanitiseTopicSlug(file.slug);
    if (!fileSlug) throw new Error(`merge reply used an unusable file name "${file.slug}"`);
    const isSplitTarget = fileSlug !== slug;
    if (isSplitTarget && existingTopics.has(fileSlug)) {
      throw new Error(`merge reply split into "${fileSlug}", which is already another topic`);
    }
    const parsed = parseFrontmatter(file.content, fileSlug);
    if (parsed.body.length === 0) throw new Error(`merge reply left "${fileSlug}" empty`);

    // The model owns title and summary; the operator owns everything else.
    const keep = fileSlug === slug ? existing.fields : {};
    const fields: Record<string, string> = { ...keep };
    if (parsed.fields[CATALOG_FIELDS.title]) fields.title = parsed.fields[CATALOG_FIELDS.title];
    if (parsed.fields[CATALOG_FIELDS.summary]) {
      fields.summary = parsed.fields[CATALOG_FIELDS.summary];
    }
    fields.updated = new Date().toISOString().slice(0, 10);
    planned.push({
      slug: fileSlug,
      path: join(deps.longTermDir, `${fileSlug}${MARKDOWN_EXTENSION}`),
      content: renderFrontmatter(fields, parsed.body),
    });
  }
  if (!planned.some((p) => p.slug === slug)) {
    throw new Error(`merge reply didn't return "${slug}" under its own name`);
  }

  if (exists) {
    const before = estimateTokens(existing.body);
    const after = planned.reduce(
      (sum, p) => sum + estimateTokens(parseFrontmatter(p.content, p.slug).body),
      0,
    );
    if (after < before * MERGE_MIN_RETAINED_RATIO) {
      throw new Error(
        `merge reply shrank "${slug}" from ≈${before} to ≈${after} tokens; refusing to lose content`,
      );
    }
  }

  if (exists) {
    const dropped = droppedIdentifiers(existing.body, planned.map((p) => p.content).join("\n"));
    if (dropped.length > 0) {
      log.info("long-term decant: merge dropped specific identifiers from a topic", {
        topic: slug,
        count: dropped.length,
        dropped: dropped.slice(0, DROPPED_IDENTIFIERS_LOG_LIMIT),
      });
    }
  }

  const written: string[] = [];
  for (const file of planned) {
    backupOrThrow(deps, file.path);
    atomicWriteFileSync(file.path, file.content);
    pruneAfterWrite(deps, file.path);
    written.push(`${file.slug}${MARKDOWN_EXTENSION}`);
  }
  return written;
}

async function decantDaily(
  deps: LongTermDecantDeps,
  config: LongTermDecantConfig,
  resolved: Resolved,
  dailyName: string,
): Promise<DailyResult> {
  const dailyPath = join(deps.longTermDir, dailyName);
  const sections = splitDailySections(readFileSync(dailyPath, "utf-8"));
  const result: DailyResult = {
    consumed: false,
    topicsWritten: [],
    topicsSplit: [],
    merged: 0,
    dropped: 0,
    left: sections.length,
    routed: false,
    failed: false,
  };
  if (sections.length === 0) {
    backupOrThrow(deps, dailyPath);
    unlinkSync(dailyPath);
    return { ...result, consumed: true, routed: true };
  }

  // 1. Route.
  const numbered = sections.map((s, i) => `----- SECTION ${i + 1} -----\n${s.text}`).join("\n\n");
  const routePrompt = loadConsolidationPrompt(deps.strategyName, ROUTE_PROMPT_FILE)
    .replace(/\{\{topic_index\}\}/g, () => renderTopicIndex(deps.longTermDir))
    .replace(/\{\{sections\}\}/g, () => numbered);

  let routes: SectionRoute[];
  try {
    const reply = await callModel(resolved.provider, {
      target: resolved.target,
      system: [{ text: routePrompt }],
      messages: [
        { role: "user", content: "Route the sections now. Output only the ROUTES block." },
      ],
      tools: [],
      maxTokens: ROUTE_MAX_TOKENS,
      temperature: config.temperature,
      thinking: THINKING_MODES.minimal,
    });
    if (reply.stopReason === "max_tokens") {
      throw new Error(`routing reply was cut off at ${ROUTE_MAX_TOKENS} tokens`);
    }
    routes = parseRoutes(reply.text, sections.length);
  } catch (err) {
    log.warn("long-term decant: couldn't route a daily, leaving it for the next run", {
      daily: dailyName,
      error: err,
    });
    return { ...result, failed: true };
  }
  result.routed = true;

  // 2. Group sections by destination, then merge each group.
  const done = new Set<number>();
  const groups = new Map<string, { title?: string; sections: number[] }>();
  for (const route of routes) {
    if ("drop" in route) {
      log.info("long-term decant: dropped a section as log-noise", {
        daily: dailyName,
        heading: sections[route.section - 1].heading,
        reason: route.drop,
      });
      done.add(route.section);
      result.dropped += 1;
      continue;
    }
    const slug = "topic" in route ? route.topic : route.newTopic.slug;
    const title = "newTopic" in route ? route.newTopic.title : undefined;
    const group = groups.get(slug) ?? { title, sections: [] };
    group.sections.push(route.section);
    groups.set(slug, group);
  }

  for (const [slug, group] of groups) {
    const groupSections = group.sections.map((n) => sections[n - 1]);

    // A topic that this merge would push past the split threshold is split
    // first, and these sections wait for the next run, when routing can see
    // the new, smaller topics.
    const incoming = groupSections.reduce((sum, section) => sum + estimateTokens(section.text), 0);
    const threshold = config.topicMaxTokens * SPLIT_THRESHOLD_RATIO;
    if (topicTokens(deps.longTermDir, slug) + incoming > threshold) {
      try {
        const written = await splitTopic(deps, config, resolved, slug);
        result.topicsSplit.push(slug);
        result.topicsWritten.push(...written);
      } catch (err) {
        result.failed = true;
        log.warn("long-term decant: couldn't split an oversized topic, keeping its sections", {
          daily: dailyName,
          topic: slug,
          error: err,
        });
      }
      continue;
    }

    try {
      const written = await mergeIntoTopic(
        deps,
        config,
        resolved,
        slug,
        group.title,
        groupSections,
      );
      for (const n of group.sections) done.add(n);
      result.merged += group.sections.length;
      result.topicsWritten.push(...written);
    } catch (err) {
      result.failed = true;
      log.warn("long-term decant: merge rejected, keeping those sections for the next run", {
        daily: dailyName,
        topic: slug,
        sections: group.sections.length,
        error: err,
      });
    }
  }

  if (done.size > 0) {
    result.consumed = removeSections(deps, dailyPath, sections, done);
  }
  result.left = sections.length - done.size;
  return result;
}

// ── State (observability) ────────────────────────────────────────

async function recordDecant(
  db: Knex | undefined,
  strategyName: string,
  outcome: LongTermDecantOutcome,
): Promise<void> {
  if (!db) return;
  const now = new Date().toISOString();
  const state = JSON.stringify({
    last_run_at: now,
    last_status: outcome.status,
    last_dailies_consumed: outcome.dailiesConsumed.length,
    last_topics_written: outcome.topicsWritten.length,
    last_sections_left: outcome.sectionsLeft,
    dailies_remaining: outcome.dailiesRemaining,
  });
  const where = {
    strategy_name: strategyName,
    scope_kind: STATE_SCOPE_KIND,
    scope_id: STATE_SCOPE_ID,
  };
  const existing = await db("memory_strategy_state").where(where).first();
  if (existing) {
    await db("memory_strategy_state")
      .where("id", existing.id as string)
      .update({ state, updated_at: now });
  } else {
    await db("memory_strategy_state").insert({
      id: randomUUID(),
      ...where,
      state,
      updated_at: now,
    });
  }
}

/** Failed-run counts per daily, from state. Empty without a database (offline runs). */
async function loadFailures(
  db: Knex | undefined,
  strategyName: string,
): Promise<Record<string, number>> {
  if (!db) return {};
  const row = await db("memory_strategy_state")
    .where({
      strategy_name: strategyName,
      scope_kind: STATE_SCOPE_KIND,
      scope_id: FAILURES_SCOPE_ID,
    })
    .first();
  if (!row) return {};
  return JSON.parse(row.state as string) as Record<string, number>;
}

async function saveFailures(
  db: Knex | undefined,
  strategyName: string,
  failures: Record<string, number>,
): Promise<void> {
  if (!db) return;
  const now = new Date().toISOString();
  const where = {
    strategy_name: strategyName,
    scope_kind: STATE_SCOPE_KIND,
    scope_id: FAILURES_SCOPE_ID,
  };
  const state = JSON.stringify(failures);
  const existing = await db("memory_strategy_state").where(where).first();
  if (existing) {
    await db("memory_strategy_state")
      .where("id", existing.id as string)
      .update({ state, updated_at: now });
  } else {
    await db("memory_strategy_state").insert({
      id: randomUUID(),
      ...where,
      state,
      updated_at: now,
    });
  }
}

// ── A run ────────────────────────────────────────────────────────

export interface DecantRunOptions {
  /** Take a batch even when no more than `maxDailyFiles` dailies are waiting. */
  force?: boolean;
  /** Put dailies set aside after repeated failures back in the queue. */
  retrySetAside?: boolean;
}

function emptyOutcome(): LongTermDecantOutcome {
  return {
    status: "decanted",
    dailiesConsumed: [],
    topicsWritten: [],
    sectionsMerged: 0,
    sectionsDropped: 0,
    sectionsLeft: 0,
    topicsSplit: [],
    dailiesSetAside: [],
    dailiesRemaining: 0,
  };
}

/**
 * One run: split up to `MAX_PROACTIVE_SPLITS_PER_RUN` oversized topics, then
 * file one batch of dailies. Dailies that have failed `MAX_DAILY_FAILED_RUNS`
 * runs in a row are set aside (listed at `warn` every run) so one stuck topic
 * can't hold up the queue.
 */
export async function decantBatch(
  deps: LongTermDecantDeps,
  config: LongTermDecantConfig,
  opts: DecantRunOptions = {},
): Promise<LongTermDecantOutcome> {
  const outcome = emptyOutcome();
  if (!existsSync(deps.longTermDir)) return { ...outcome, status: "not-found" };

  let failures = await loadFailures(deps.db, deps.strategyName);
  if (opts.retrySetAside && Object.keys(failures).length > 0) {
    log.info("long-term decant: retrying set-aside dailies", { dailies: Object.keys(failures) });
    failures = {};
  }
  const setAside = new Set(
    Object.entries(failures)
      .filter(([, count]) => count >= MAX_DAILY_FAILED_RUNS)
      .map(([name]) => name),
  );

  const names = readdirSync(deps.longTermDir);
  const { batch, dailyCount } = selectBatch(names, config.maxDailyFiles, config.decantBatchSize, {
    force: opts.force,
    exclude: setAside,
  });
  outcome.dailiesSetAside = [...setAside].filter((name) => names.includes(name)).sort();

  const threshold = config.topicMaxTokens * SPLIT_THRESHOLD_RATIO;
  const oversized = [...topicSlugs(deps.longTermDir)]
    .map((slug) => ({ slug, tokens: topicTokens(deps.longTermDir, slug) }))
    .filter((t) => t.tokens > threshold)
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, MAX_PROACTIVE_SPLITS_PER_RUN);

  if (batch.length === 0 && oversized.length === 0) {
    return {
      ...outcome,
      status: "skipped-ineligible",
      dailiesRemaining: dailyCount,
      detail: `${dailyCount} daily file(s), keep threshold ${config.maxDailyFiles}`,
    };
  }

  const alias = resolveAlias(config.modelAlias, deps.aliases);
  const provider = getProvider(alias.target.provider);
  if (!provider) {
    log.error("long-term decant: provider not found", {
      provider: alias.target.provider,
      alias: config.modelAlias,
    });
    return {
      ...outcome,
      status: "error",
      dailiesRemaining: dailyCount,
      detail: "provider not found",
    };
  }
  const resolved: Resolved = { provider, target: alias.target };

  // 1. Proactive splits of topics already over the threshold.
  let splitFailures = 0;
  for (const { slug } of oversized) {
    try {
      outcome.topicsWritten.push(...(await splitTopic(deps, config, resolved, slug)));
      outcome.topicsSplit.push(slug);
    } catch (err) {
      splitFailures += 1;
      log.warn("long-term decant: couldn't split an oversized topic", { topic: slug, error: err });
    }
  }

  // 2. File the batch.
  let routedAny = false;
  for (const dailyName of batch) {
    const daily = await decantDaily(deps, config, resolved, dailyName);
    routedAny ||= daily.routed;
    if (daily.consumed) outcome.dailiesConsumed.push(dailyName);
    outcome.topicsWritten.push(...daily.topicsWritten);
    outcome.topicsSplit.push(...daily.topicsSplit);
    outcome.sectionsMerged += daily.merged;
    outcome.sectionsDropped += daily.dropped;
    outcome.sectionsLeft += daily.left;

    if (daily.consumed || !daily.failed) {
      delete failures[dailyName];
    } else {
      failures[dailyName] = (failures[dailyName] ?? 0) + 1;
      if (failures[dailyName] >= MAX_DAILY_FAILED_RUNS) outcome.dailiesSetAside.push(dailyName);
    }
  }
  await saveFailures(deps.db, deps.strategyName, failures);

  outcome.topicsWritten = [...new Set(outcome.topicsWritten)];
  outcome.topicsSplit = [...new Set(outcome.topicsSplit)];
  outcome.dailiesSetAside = [...new Set(outcome.dailiesSetAside)].sort();
  outcome.dailiesRemaining = dailyCount - outcome.dailiesConsumed.length;

  const details: string[] = [];
  if (outcome.sectionsLeft > 0)
    details.push(`${outcome.sectionsLeft} section(s) kept for the next run`);
  if (outcome.topicsSplit.length > 0) details.push(`split ${outcome.topicsSplit.join(", ")}`);
  if (outcome.dailiesSetAside.length > 0) {
    details.push(`${outcome.dailiesSetAside.length} daily(s) set aside after repeated failures`);
  }
  if (batch.length > 0 && !routedAny) {
    outcome.status = "error";
    details.unshift("no daily in the batch could be routed");
  } else if (outcome.sectionsLeft > 0 || splitFailures > 0) {
    outcome.status = "partial";
  }
  if (details.length > 0) outcome.detail = details.join("; ");

  if (outcome.dailiesSetAside.length > 0) {
    log.warn(
      "long-term decant: dailies set aside after repeated failures; retry with --retry-set-aside",
      {
        dailies: outcome.dailiesSetAside,
      },
    );
  }
  await recordDecant(deps.db, deps.strategyName, outcome);
  const summary = {
    status: outcome.status,
    model: `${alias.target.provider}/${alias.target.model}`,
    dailiesConsumed: outcome.dailiesConsumed.length,
    topicsWritten: outcome.topicsWritten.length,
    topicsSplit: outcome.topicsSplit.length,
    sectionsMerged: outcome.sectionsMerged,
    sectionsDropped: outcome.sectionsDropped,
    sectionsLeft: outcome.sectionsLeft,
    dailiesRemaining: outcome.dailiesRemaining,
  };
  if (outcome.status === "decanted") {
    log.info("long-term decant: filed dailies into topics", summary);
  } else {
    log.warn("long-term decant: run finished with work left over", summary);
  }
  return outcome;
}

const DEFAULT_LOCK_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_LOCK_STALE_MS = 30 * 60 * 1000;

/** Run one decant batch under the shared dream/housekeeping lock. */
export async function runLongTermDecant(
  deps: LongTermDecantDeps,
  config: LongTermDecantConfig,
  opts: DecantRunOptions = {},
): Promise<LongTermDecantResult> {
  const startTime = Date.now();
  let release: (() => void) | null = null;
  if (deps.lockfilePath) {
    release = await acquireProcessLock(deps.lockfilePath, {
      holder: "housekeeping",
      waitMs: deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
      staleMs: deps.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
    });
    if (!release) {
      log.warn("long-term decant: couldn't get the lock within the wait budget", {
        lockfilePath: deps.lockfilePath,
      });
      return {
        lockHeld: true,
        outcome: { ...emptyOutcome(), status: "error" },
        durationMs: Date.now() - startTime,
      };
    }
  }
  try {
    const outcome = await decantBatch(deps, config, opts);
    return { lockHeld: false, outcome, durationMs: Date.now() - startTime };
  } finally {
    release?.();
  }
}
