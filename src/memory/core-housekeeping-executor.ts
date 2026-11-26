/**
 * Core-memory housekeeping (M49 phase 3).
 *
 * `core.md` is loaded into every request, so it has a size budget
 * (`[memory.core].max_tokens`, default 6,000). The old core tidy rewrote the
 * whole file in one model call; once core passed 16k tokens that call could no
 * longer fit its output, and core only grew. This replaces it with three
 * bounded steps, each skipped when there's nothing to do:
 *
 *   1. **File the unfiled.** The nightly dream adds new facts under
 *      `## Unfiled`. One routing call (the section index and a batch of those
 *      bullets in, a small JSON table out) sends each to an existing section, a
 *      new section, down to long-term memory, or drops it.
 *   2. **Merge per section.** One call per section that received facts: that
 *      section and its new bullets in, the section out. Bounded by one section.
 *   3. **Keep to the budget.** When core is over budget, the model sees the
 *      movable sections (and parts of big ones) as numbered blocks and returns
 *      which to move. The code moves the text; the reply stays small.
 *
 * **Nothing leaves core by being deleted.** Demoted material is written into
 * `long-term/` as a daily-style file (`<iso>-core-demotion-dream.md`), and the
 * long-term decant files it into topics with its own routing and guards. Only
 * facts the router judges to have no lasting value are dropped, and each drop
 * is logged with its reason.
 *
 * Sections marked `<!-- keep -->` are never offered for demotion. Merges keep
 * every email address and URL, and a merge that loses more than half a section
 * is refused. Every write is vault-snapshotted, under the shared memory lock.
 *
 * See `core-memory.ts`.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Knex } from "knex";

import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { log } from "../lib/log.js";
import { acquireProcessLock } from "../lib/process-lock.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider, type ModelProvider } from "../providers/base.js";
import type { CanonicalRequest } from "../providers/types.js";
import { THINKING_MODES, type ThinkingMode } from "../providers/thinking.js";
import type { PrunePolicy, Vault } from "../vault/index.js";
import { CORE_DEFAULTS } from "../constants.js";
import { loadConsolidationPrompt } from "./consolidation-prompt.js";
import {
  parseCore,
  refileSection,
  renderCore,
  splitBullets,
  type CoreDocument,
  type CoreSection,
} from "./core-memory.js";
import { CORE_DEMOTION_FILE_SUFFIX } from "./long-term-catalog.js";
import { estimateTokens } from "./token-estimator.js";

const ROUTE_PROMPT_FILE = "core-route-prompt.md";
const MERGE_PROMPT_FILE = "core-merge-prompt.md";
const DEMOTE_PROMPT_FILE = "core-demote-prompt.md";

/** Observability only: the last run's outcome in `memory_strategy_state`. */
const STATE_SCOPE_KIND = "global";
const STATE_SCOPE_ID = "core-housekeeping";

/**
 * Output budget for the routing and demotion calls. The replies are small JSON,
 * but these calls keep the model's default thinking (they're judgement calls:
 * with thinking off, validation on Zee's core demoted "Contacts & principals"
 * while keeping project sections), and thinking comes out of this budget.
 */
const PLAN_MAX_TOKENS = 16_384;

/** A merge that returns less than this share of the section's size is refused. */
const MERGE_MIN_RETAINED_RATIO = 0.5;

// Email and URL retention primitives.
const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_REGEX = /https?:\/\/[^\s)<>"'\]}]+/gi;
/** Trailing punctuation the URL regex may catch but isn't part of the URL. */
const URL_TRAILING_PUNCT = /[.,;:!?/]+$/;

// ── Types ────────────────────────────────────────────────────────

export interface CoreHousekeepingConfig {
  modelAlias: string;
  temperature: number;
  /** Output budget for one section merge. */
  maxTokens: number;
  /** Core's size budget in estimated tokens (`[memory.core].max_tokens`). */
  budgetTokens: number;
  /** How many unfiled bullets one run routes. */
  unfiledBatchSize: number;
}

export interface CoreHousekeepingDeps {
  /** Observability store. Omit for offline validation against a copy. */
  db?: Knex;
  aliases: AliasMap;
  strategyName: string;
  /** Absolute path to `core.md`. */
  coreMemoryPath: string;
  /** The `long-term/` directory demoted material is written into. */
  longTermDir: string;
  /** Snapshots before every write. Omit only for throwaway copies. */
  vault?: Vault;
  prunePolicy?: PrunePolicy;
  /** Shared dream/housekeeping lockfile. Absent → no locking (tests). */
  lockfilePath?: string;
  lockWaitMs?: number;
  lockStaleMs?: number;
}

export type CoreTidyStatus =
  | "tidied" // every step it attempted succeeded
  | "partial" // some step failed; what's left is retried next run
  | "unchanged" // nothing unfiled and under budget: no model calls
  | "not-found" // no core.md
  | "error"; // provider missing, or the refile couldn't be done

export interface CoreTidyOutcome {
  status: CoreTidyStatus;
  beforeTokens: number;
  afterTokens: number;
  budgetTokens: number;
  /** Unfiled bullets merged into existing or new sections. */
  filed: number;
  /** Bullets and sections moved down to long-term memory. */
  demoted: number;
  /** Unfiled bullets dropped as having no lasting value. */
  dropped: number;
  /** Unfiled bullets still waiting after this run. */
  unfiledLeft: number;
  sectionsMerged: string[];
  sectionsCreated: string[];
  /** Headings of the sections (or parts) moved to long-term. */
  sectionsDemoted: string[];
  /** The long-term file demoted material was written to, if any. */
  demotionFile?: string;
  detail?: string;
}

export interface CoreHousekeepingResult {
  lockHeld: boolean;
  outcome: CoreTidyOutcome;
  durationMs: number;
}

export interface RunCoreHousekeepingOptions {
  /** One-off repair: move this section's bullets into `## Unfiled` first. */
  refileSection?: string;
}

// ── Pure helpers (unit-tested without a model) ───────────────────

/** Must-keep identifiers for the retention gate. */
export interface CoreEntities {
  emails: string[];
  urls: string[];
}

function normaliseUrl(raw: string): string {
  return raw.replace(URL_TRAILING_PUNCT, "").toLowerCase();
}

export function extractCoreEntities(content: string): CoreEntities {
  const emails = Array.from(
    new Set((content.match(EMAIL_REGEX) ?? []).map((e) => e.toLowerCase())),
  );
  const urls = Array.from(new Set((content.match(URL_REGEX) ?? []).map(normaliseUrl)));
  return { emails, urls };
}

/** The emails and URLs in `before` that don't appear anywhere in `after`. */
export function missingEntities(before: string, after: string): string[] {
  const wanted = extractCoreEntities(before);
  const haystack = after.toLowerCase();
  return [
    ...wanted.emails.filter((e) => !haystack.includes(e)).map((e) => `email ${e}`),
    ...wanted.urls.filter((u) => !haystack.includes(u)).map((u) => `url ${u}`),
  ];
}

export type CoreRoute =
  | { bullet: number; section: string }
  | { bullet: number; newSection: string }
  | { bullet: number; demote: string }
  | { bullet: number; drop: string };

/**
 * Index annotations a model may copy into a section name: ` | ≈123 tokens`,
 * ` | permanent`, or a parenthesised `(permanent)`.
 */
const INDEX_ANNOTATION_PATTERN = /(\s*(\|[^|]*|\((permanent|kept?)\)))+\s*$/i;

function normaliseHeading(heading: string): string {
  return heading.replace(INDEX_ANNOTATION_PATTERN, "").trim().toLowerCase();
}

/**
 * Parse the routing reply. A `section` naming no existing section is treated
 * as a new one, and a `new_section` matching an existing heading as that
 * section (case-insensitively, ignoring any index annotations the model copied
 * along with the name). Throws unless every bullet is routed once.
 */
export function parseCoreRoutes(
  text: string,
  bulletCount: number,
  headings: readonly string[],
): CoreRoute[] {
  const match = text.match(/<<<ROUTES>>>\s*([\s\S]*?)\s*<<<END>>>/);
  let raw: unknown;
  try {
    raw = JSON.parse((match ? match[1] : text).trim());
  } catch (err) {
    throw new Error(`routing reply isn't valid JSON: ${(err as Error).message}`, { cause: err });
  }
  if (!Array.isArray(raw)) throw new Error("routing reply isn't a JSON array");

  const existing = new Map(headings.map((h) => [normaliseHeading(h), h]));
  const routes = new Map<number, CoreRoute>();
  for (const item of raw as Record<string, unknown>[]) {
    const bullet = item.bullet;
    if (typeof bullet !== "number" || bullet < 1 || bullet > bulletCount) {
      throw new Error(`routing reply names fact ${String(bullet)} of ${bulletCount}`);
    }
    if (routes.has(bullet)) throw new Error(`routing reply routes fact ${bullet} twice`);

    const named =
      typeof item.section === "string"
        ? item.section
        : typeof item.new_section === "string"
          ? item.new_section
          : undefined;
    if (named !== undefined && named.trim().length > 0) {
      const found = existing.get(normaliseHeading(named));
      const cleaned = named.replace(INDEX_ANNOTATION_PATTERN, "").trim();
      routes.set(bullet, found ? { bullet, section: found } : { bullet, newSection: cleaned });
    } else if (typeof item.demote === "string" && item.demote.trim().length > 0) {
      routes.set(bullet, { bullet, demote: item.demote.trim() });
    } else if (typeof item.drop === "string") {
      routes.set(bullet, { bullet, drop: item.drop });
    } else {
      throw new Error(`routing reply gives no destination for fact ${bullet}`);
    }
  }
  if (routes.size !== bulletCount) {
    throw new Error(`routing reply covers ${routes.size} of ${bulletCount} facts`);
  }
  return [...routes.values()].sort((a, b) => a.bullet - b.bullet);
}

/** A demotable piece of core: a whole section, or a run of bullets from a big one. */
export interface DemoteBlock {
  sectionIndex: number;
  heading: string;
  /** Indexes into `splitBullets(section.body)`. */
  bulletIndexes: number[];
  text: string;
}

/** The blocks offered for demotion: every section not marked keep, big ones in parts. */
export function demotionBlocks(doc: CoreDocument, maxBlockTokens: number): DemoteBlock[] {
  const blocks: DemoteBlock[] = [];
  for (const [sectionIndex, section] of doc.sections.entries()) {
    if (section.keep) continue;
    const bullets = splitBullets(section.body);
    let current: number[] = [];
    let part = 1;
    const flush = (): void => {
      if (current.length === 0) return;
      const isWhole = current.length === bullets.length;
      blocks.push({
        sectionIndex,
        heading: isWhole ? section.heading : `${section.heading} (part ${part})`,
        bulletIndexes: current,
        text: current.map((index) => bullets[index]).join("\n"),
      });
      part += 1;
      current = [];
    };
    for (const bulletIndex of bullets.keys()) {
      const next = [...current, bulletIndex];
      const tokens = estimateTokens(next.map((index) => bullets[index]).join("\n"));
      if (tokens > maxBlockTokens && current.length > 0) flush();
      current.push(bulletIndex);
    }
    flush();
  }
  return blocks;
}

/** Parse a demotion plan: block numbers, each valid and listed once. */
export function parseDemotionPlan(text: string, blockCount: number): number[] {
  const match = text.match(/<<<DEMOTE>>>\s*([\s\S]*?)\s*<<<END>>>/);
  let raw: unknown;
  try {
    raw = JSON.parse((match ? match[1] : text).trim());
  } catch (err) {
    throw new Error(`demotion plan isn't valid JSON: ${(err as Error).message}`, { cause: err });
  }
  const list = (raw as { demote?: unknown }).demote;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("demotion plan moves nothing");
  }
  const seen = new Set<number>();
  for (const n of list) {
    if (typeof n !== "number" || n < 1 || n > blockCount) {
      throw new Error(`demotion plan names block ${String(n)} of ${blockCount}`);
    }
    if (seen.has(n)) throw new Error(`demotion plan names block ${n} twice`);
    seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

/** The long-term file content for demoted material: one `###` heading per group. */
export function renderDemotion(groups: { heading: string; text: string }[]): string {
  return `${groups.map((g) => `### ${g.heading}\n${g.text.trim()}`).join("\n\n")}\n`;
}

// ── Model calls ──────────────────────────────────────────────────

interface Resolved {
  provider: ModelProvider;
  target: CanonicalRequest["target"];
}

async function callModel(
  resolved: Resolved,
  prompt: string,
  instruction: string,
  maxTokens: number,
  temperature: number,
  thinking: ThinkingMode | undefined,
): Promise<string> {
  const response = await resolved.provider.send({
    target: resolved.target,
    system: [{ text: prompt }],
    messages: [{ role: "user", content: instruction }],
    tools: [],
    maxTokens,
    temperature,
    ...(thinking ? { thinking } : {}),
  });
  if (response.stopReason === "max_tokens") {
    throw new Error(`reply was cut off at ${maxTokens} tokens`);
  }
  return response.content
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

function renderSectionIndex(doc: CoreDocument): string {
  if (doc.sections.length === 0) return "(no sections yet)";
  return doc.sections
    .map((s) => `- ${s.heading} | ≈${estimateTokens(s.body)} tokens${s.keep ? " | permanent" : ""}`)
    .join("\n");
}

/** Merge new bullets into one section, returning its new body or throwing why not. */
async function mergeSection(
  deps: CoreHousekeepingDeps,
  config: CoreHousekeepingConfig,
  resolved: Resolved,
  section: CoreSection,
  bullets: string[],
): Promise<string> {
  const newBullets = bullets.join("\n");
  const prompt = loadConsolidationPrompt(deps.strategyName, MERGE_PROMPT_FILE, {
    section_heading: section.heading,
  })
    .replace(/\{\{section_body\}\}/g, () => section.body || "(empty)")
    .replace(/\{\{new_bullets\}\}/g, () => newBullets);
  const reply = await callModel(
    resolved,
    prompt,
    "Merge now. Output only the SECTION block.",
    config.maxTokens,
    config.temperature,
    THINKING_MODES.minimal,
  );
  const match = reply.match(/<<<SECTION>>>\s*([\s\S]*?)\s*<<<END>>>/);
  const body = (match ? match[1] : "").trim();
  if (body.length === 0) throw new Error("merge reply had no SECTION block");

  const before = estimateTokens(section.body);
  const after = estimateTokens(body);
  if (after < before * MERGE_MIN_RETAINED_RATIO) {
    throw new Error(`merge shrank "${section.heading}" from ≈${before} to ≈${after} tokens`);
  }
  const lost = missingEntities(`${section.body}\n${newBullets}`, body);
  if (lost.length > 0) throw new Error(`merge dropped ${lost.join(", ")}`);
  return body;
}

// ── One run ──────────────────────────────────────────────────────

function emptyOutcome(budgetTokens: number): CoreTidyOutcome {
  return {
    status: "unchanged",
    beforeTokens: 0,
    afterTokens: 0,
    budgetTokens,
    filed: 0,
    demoted: 0,
    dropped: 0,
    unfiledLeft: 0,
    sectionsMerged: [],
    sectionsCreated: [],
    sectionsDemoted: [],
  };
}

function writeWithVault(deps: CoreHousekeepingDeps, path: string, content: string): void {
  if (deps.vault && existsSync(path)) deps.vault.backup(path);
  atomicWriteFileSync(path, content);
  if (deps.vault && deps.prunePolicy) deps.vault.prune(path, deps.prunePolicy);
}

async function recordRun(deps: CoreHousekeepingDeps, outcome: CoreTidyOutcome): Promise<void> {
  if (!deps.db) return;
  const now = new Date().toISOString();
  const where = {
    strategy_name: deps.strategyName,
    scope_kind: STATE_SCOPE_KIND,
    scope_id: STATE_SCOPE_ID,
  };
  const state = JSON.stringify({
    last_run_at: now,
    last_status: outcome.status,
    before_tokens: outcome.beforeTokens,
    after_tokens: outcome.afterTokens,
    unfiled_left: outcome.unfiledLeft,
  });
  const existing = await deps.db("memory_strategy_state").where(where).first();
  if (existing) {
    await deps
      .db("memory_strategy_state")
      .where("id", existing.id as string)
      .update({ state, updated_at: now });
  } else {
    await deps
      .db("memory_strategy_state")
      .insert({ id: randomUUID(), ...where, state, updated_at: now });
  }
}

/** Run the core steps once. Doesn't lock; `runCoreHousekeeping` does. */
export async function tidyCore(
  deps: CoreHousekeepingDeps,
  config: CoreHousekeepingConfig,
  opts: RunCoreHousekeepingOptions = {},
): Promise<CoreTidyOutcome> {
  const outcome = emptyOutcome(config.budgetTokens);
  if (!existsSync(deps.coreMemoryPath)) return { ...outcome, status: "not-found" };

  let content = readFileSync(deps.coreMemoryPath, "utf-8");
  if (opts.refileSection) {
    try {
      content = refileSection(content, opts.refileSection);
    } catch (err) {
      return { ...outcome, status: "error", detail: (err as Error).message };
    }
    writeWithVault(deps, deps.coreMemoryPath, content);
    log.info("core housekeeping: refiled a section into ## Unfiled", {
      section: opts.refileSection,
    });
  }

  const doc = parseCore(content);
  outcome.beforeTokens = estimateTokens(content);
  const overBudget = (): boolean => estimateTokens(renderCore(doc)) > config.budgetTokens;
  if (doc.unfiled.length === 0 && !overBudget()) {
    outcome.afterTokens = outcome.beforeTokens;
    return outcome;
  }

  const alias = resolveAlias(config.modelAlias, deps.aliases);
  const provider = getProvider(alias.target.provider);
  if (!provider) {
    return { ...outcome, status: "error", detail: `no provider "${alias.target.provider}"` };
  }
  const resolved: Resolved = { provider, target: alias.target };
  const demotions: { heading: string; text: string }[] = [];
  let failed = false;

  // 1. File a batch of unfiled bullets.
  if (doc.unfiled.length > 0) {
    const batch = doc.unfiled.slice(0, config.unfiledBatchSize);
    const handled = new Set<number>();
    try {
      const prompt = loadConsolidationPrompt(deps.strategyName, ROUTE_PROMPT_FILE)
        .replace(/\{\{section_index\}\}/g, () => renderSectionIndex(doc))
        .replace(/\{\{bullets\}\}/g, () =>
          batch.map((b, i) => `${i + 1}. ${b.replace(/^- /, "")}`).join("\n"),
        );
      const reply = await callModel(
        resolved,
        prompt,
        "Sort the facts now. Output only the ROUTES block.",
        PLAN_MAX_TOKENS,
        config.temperature,
        undefined,
      );
      const routes = parseCoreRoutes(
        reply,
        batch.length,
        doc.sections.map((s) => s.heading),
      );

      const toSection = new Map<string, number[]>();
      const toNewSection = new Map<string, number[]>();
      const toLongTerm = new Map<string, number[]>();
      const add = (map: Map<string, number[]>, key: string, n: number): void => {
        map.set(key, [...(map.get(key) ?? []), n]);
      };
      for (const route of routes) {
        if ("section" in route) add(toSection, route.section, route.bullet);
        else if ("newSection" in route) add(toNewSection, route.newSection, route.bullet);
        else if ("demote" in route) add(toLongTerm, route.demote, route.bullet);
        else {
          log.info("core housekeeping: dropped a fact as having no lasting value", {
            fact: batch[route.bullet - 1].slice(0, 120),
            reason: route.drop,
          });
          handled.add(route.bullet);
          outcome.dropped += 1;
        }
      }

      for (const [heading, numbers] of toSection) {
        const section = doc.sections.find((s) => s.heading === heading);
        if (!section) continue;
        try {
          section.body = await mergeSection(
            deps,
            config,
            resolved,
            section,
            numbers.map((n) => batch[n - 1]),
          );
          numbers.forEach((n) => handled.add(n));
          outcome.filed += numbers.length;
          outcome.sectionsMerged.push(heading);
        } catch (err) {
          failed = true;
          log.warn("core housekeeping: merge refused, keeping those facts unfiled", {
            section: heading,
            facts: numbers.length,
            error: err,
          });
        }
      }
      for (const [heading, numbers] of toNewSection) {
        doc.sections.push({
          heading,
          keep: false,
          body: numbers.map((n) => batch[n - 1]).join("\n"),
        });
        numbers.forEach((n) => handled.add(n));
        outcome.filed += numbers.length;
        outcome.sectionsCreated.push(heading);
      }
      for (const [topic, numbers] of toLongTerm) {
        demotions.push({ heading: topic, text: numbers.map((n) => batch[n - 1]).join("\n") });
        numbers.forEach((n) => handled.add(n));
        outcome.demoted += numbers.length;
      }
    } catch (err) {
      failed = true;
      log.warn("core housekeeping: couldn't route the unfiled facts, keeping them", {
        error: err,
      });
    }
    doc.unfiled = doc.unfiled.filter((unusedValue, i) => i >= batch.length || !handled.has(i + 1));
  }

  // 2. Keep to the budget, once everything unfiled has been filed: unfiled facts
  // count towards core's size, and demoting sections to make room for facts
  // that later runs file back into sections would push out the wrong material.
  if (doc.unfiled.length > 0 && overBudget()) {
    log.info(
      "core housekeeping: over budget, but leaving demotion until the unfiled facts are filed",
      {
        unfiled: doc.unfiled.length,
      },
    );
  } else if (overBudget()) {
    const blocks = demotionBlocks(doc, CORE_DEFAULTS.DEMOTE_BLOCK_MAX_TOKENS);
    const current = estimateTokens(renderCore(doc));
    if (blocks.length === 0) {
      log.warn("core housekeeping: over budget, but every section is marked keep", {
        tokens: current,
        budget: config.budgetTokens,
      });
    } else {
      try {
        const numbered = blocks
          .map(
            (b, i) =>
              `----- BLOCK ${i + 1}: ${b.heading} (≈${estimateTokens(b.text)} tokens) -----\n${b.text}`,
          )
          .join("\n\n");
        const prompt = loadConsolidationPrompt(deps.strategyName, DEMOTE_PROMPT_FILE, {
          current_tokens: String(current),
          budget_tokens: String(config.budgetTokens),
          excess_tokens: String(current - config.budgetTokens),
        }).replace(/\{\{blocks\}\}/g, () => numbered);
        const reply = await callModel(
          resolved,
          prompt,
          "Choose now. Output only the DEMOTE block.",
          PLAN_MAX_TOKENS,
          config.temperature,
          undefined,
        );
        const chosen = parseDemotionPlan(reply, blocks.length).map((n) => blocks[n - 1]);

        const removeBySection = new Map<number, Set<number>>();
        for (const block of chosen) {
          demotions.push({ heading: block.heading, text: block.text });
          outcome.sectionsDemoted.push(block.heading);
          outcome.demoted += block.bulletIndexes.length;
          const set = removeBySection.get(block.sectionIndex) ?? new Set<number>();
          block.bulletIndexes.forEach((i) => set.add(i));
          removeBySection.set(block.sectionIndex, set);
        }
        doc.sections = doc.sections
          .map((section, index) => {
            const remove = removeBySection.get(index);
            if (!remove) return section;
            const kept = splitBullets(section.body).filter((unusedValue, i) => !remove.has(i));
            return { ...section, body: kept.join("\n") };
          })
          .filter((section) => section.body.length > 0 || section.keep);
      } catch (err) {
        failed = true;
        log.warn("core housekeeping: couldn't plan a demotion, core stays over budget", {
          tokens: current,
          budget: config.budgetTokens,
          error: err,
        });
      }
    }
  }

  // Write the demotion file first, so nothing leaves core before it's safe.
  if (demotions.length > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = `${stamp}${CORE_DEMOTION_FILE_SUFFIX}`;
    writeWithVault(deps, join(deps.longTermDir, file), renderDemotion(demotions));
    outcome.demotionFile = file;
  }
  const rendered = renderCore(doc);
  if (rendered !== content) writeWithVault(deps, deps.coreMemoryPath, rendered);

  outcome.afterTokens = estimateTokens(rendered);
  outcome.unfiledLeft = doc.unfiled.length;
  const changed = rendered !== content || demotions.length > 0;
  outcome.status = failed ? "partial" : changed ? "tidied" : "unchanged";
  const notes: string[] = [];
  if (outcome.unfiledLeft > 0) notes.push(`${outcome.unfiledLeft} fact(s) still unfiled`);
  if (outcome.afterTokens > config.budgetTokens) {
    notes.push(`still ≈${outcome.afterTokens - config.budgetTokens} tokens over budget`);
  }
  if (notes.length > 0) outcome.detail = `${notes.join("; ")}; continues next run`;

  await recordRun(deps, outcome);
  log.info("core housekeeping: run finished", {
    status: outcome.status,
    beforeTokens: outcome.beforeTokens,
    afterTokens: outcome.afterTokens,
    budget: config.budgetTokens,
    filed: outcome.filed,
    demoted: outcome.demoted,
    dropped: outcome.dropped,
    unfiledLeft: outcome.unfiledLeft,
  });
  return outcome;
}

const DEFAULT_LOCK_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_LOCK_STALE_MS = 30 * 60 * 1000;

/** Run the core steps under the shared dream/housekeeping lock. */
export async function runCoreHousekeeping(
  deps: CoreHousekeepingDeps,
  config: CoreHousekeepingConfig,
  opts: RunCoreHousekeepingOptions = {},
): Promise<CoreHousekeepingResult> {
  const startTime = Date.now();
  let release: (() => void) | null = null;
  if (deps.lockfilePath) {
    release = await acquireProcessLock(deps.lockfilePath, {
      holder: "housekeeping",
      waitMs: deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
      staleMs: deps.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
    });
    if (!release) {
      log.warn("core housekeeping: couldn't get the lock within the wait budget", {
        lockfilePath: deps.lockfilePath,
      });
      return {
        lockHeld: true,
        outcome: { ...emptyOutcome(config.budgetTokens), status: "error" },
        durationMs: Date.now() - startTime,
      };
    }
  }
  try {
    const outcome = await tidyCore(deps, config, opts);
    return { lockHeld: false, outcome, durationMs: Date.now() - startTime };
  } finally {
    release?.();
  }
}
