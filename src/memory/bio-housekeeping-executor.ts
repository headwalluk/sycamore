/**
 * Bio housekeeping executor.
 *
 * Runs the "bio tidy" pass: takes an address-book contact bio that has
 * accreted weeks of `## Dream updates (date)` sections, sends it to an LLM
 * with the bio-tidy prompt, and writes back a single de-duplicated biography.
 * The deterministic counterpart to the dream — the dream *appends* nightly,
 * this *reconciles* what the dream wrote.
 *
 * The "bio tidy" pass (see docs/housekeeping.md). Mirrors the shape of
 * `dream-executor.ts`: a standalone executor called from the CLI, with the
 * tidy *policy* living in the strategy's `bio-tidy-prompt.md`.
 *
 * Two safety gates bracket the LLM call:
 *
 *   - **Eligibility (pre-run, deterministic).** Only bios with real accretion —
 *     at least `minDreamSections` `## Dream updates` sections — are tidied.
 *     A short / new / near-empty bio has nothing to collapse, and running the
 *     LLM on it risks needless restructuring, so it is left untouched.
 *
 *   - **Entity-retention (post-run, deterministic).** Before writing, every
 *     must-keep fact present in the *input* — the name, every email address,
 *     every birth year — must still be present in the *output*. A rewrite that
 *     dropped one is rejected and the original is left untouched. This is the
 *     deliberate alternative to a shrink-percentage gate (a good tidy is a
 *     large, intended shrink; what we actually guard is information loss).
 *
 * A passing tidy is written through the vault (a pre-write snapshot) and
 * `atomicWriteFileSync`, under the shared housekeeping lock.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { log } from "../lib/log.js";
import { acquireProcessLock } from "../lib/process-lock.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import type { CanonicalRequest, StopReason } from "../providers/types.js";
import { THINKING_MODES } from "../providers/thinking.js";
import type { PrunePolicy, Vault } from "../vault/index.js";
import { loadConsolidationPrompt } from "./consolidation-prompt.js";

const BIO_TIDY_PROMPT_FILE = "bio-tidy-prompt.md";
const DREAM_UPDATES_HEADING = "## Dream updates";
const MARKDOWN_EXTENSION = ".md";

// ── Types ────────────────────────────────────────────────────────

export interface BioHousekeepingConfig {
  /** Model alias for the tidy LLM call. */
  modelAlias: string;
  /** Sampling temperature. Low — this is reconciliation, not creativity. */
  temperature: number;
  /** Max tokens for the rewritten bio. */
  maxTokens: number;
  /** Minimum `## Dream updates` sections for a bio to be eligible. */
  minDreamSections: number;
}

export interface BioHousekeepingDeps {
  aliases: AliasMap;
  strategyName: string;
  addressBookDir: string;
  /**
   * The vault used to snapshot a bio before overwriting it. Production always
   * provides one — a snapshot failure then aborts the write, so trust data is
   * never overwritten unversioned. Omitted only for tests / operator-driven
   * validation runs against throwaway bio copies outside the Sycamore root.
   */
  vault?: Vault;
  /**
   * Vault version-pruning policy, applied to a bio's history right after it is
   * tidied (a new version having just been taken). Omit to skip pruning.
   */
  prunePolicy?: PrunePolicy;
  /** Shared housekeeping/dream lockfile. When absent, locking is skipped (tests). */
  lockfilePath?: string;
  /** Wait-then-run budget for the lock, in ms. Default: a long wait. */
  lockWaitMs?: number;
  /** Stale-lock reclaim ceiling, in ms. */
  lockStaleMs?: number;
}

export type BioTidyStatus =
  | "tidied" // rewrote the bio
  | "unchanged" // LLM returned the same content
  | "skipped-ineligible" // too few dream-update sections
  | "skipped-gate" // entity-retention gate rejected the rewrite
  | "empty-response" // LLM returned nothing usable
  | "truncated" // hit max_tokens; output discarded rather than written half-finished
  | "not-found" // no bio file for this slug
  | "error"; // provider missing / call failed

export interface BioTidyOutcome {
  slug: string;
  status: BioTidyStatus;
  /** Number of `## Dream updates` sections found in the input. */
  dreamSections: number;
  /** Human-readable detail (gate misses, error message, …). */
  detail?: string;
  beforeBytes?: number;
  afterBytes?: number;
}

export interface BioHousekeepingResult {
  /** True when the lock couldn't be acquired (another writer held it). */
  lockHeld: boolean;
  outcomes: BioTidyOutcome[];
  durationMs: number;
}

export interface RunBioHousekeepingOptions {
  /** Restrict to these contact slugs. When omitted, all bios are considered. */
  slugs?: string[];
  /** Bypass the eligibility gate (for operator-driven validation / forced runs). */
  force?: boolean;
}

// ── Deterministic helpers (pure; unit-tested without an LLM) ──────

/** Count the `## Dream updates` sections in a bio — the accretion signal. */
export function countDreamUpdateSections(content: string): number {
  let count = 0;
  for (const line of content.split("\n")) {
    if (line.startsWith(DREAM_UPDATES_HEADING)) count += 1;
  }
  return count;
}

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const H1_REGEX = /^#\s+(.+?)\s*$/m;
const BIRTH_LINE_REGEX = /\b(born|birth|date of birth|d\.o\.b|dob)\b/i;
const YEAR_REGEX = /\b(19|20)\d{2}\b/g;
const ISO_DATE_REGEX = /\d{4}-\d{2}-\d{2}/g;
/**
 * An ISO date straight after the birth keyword ("Date of birth: 1970-03-14",
 * "born 1970-03-14"): the date of birth itself, not a "mentioned on" date.
 */
const ISO_BIRTH_DATE_REGEX =
  /\b(?:born|birth|d\.o\.b|dob)\b[^\d\n]{0,12}((?:19|20)\d{2})-\d{2}-\d{2}/gi;

/** Must-keep entities extracted from a bio, for the retention gate. */
export interface BioEntities {
  /** The `# Name` H1 text, or null if absent. */
  name: string | null;
  /** Unique email addresses (lowercased). */
  emails: string[];
  /** Distinct 4-digit years mentioned on a birth/DOB line. */
  birthYears: string[];
}

export function extractBioEntities(content: string): BioEntities {
  const h1 = content.match(H1_REGEX);
  const name = h1 ? h1[1].trim() : null;

  const emails = Array.from(
    new Set((content.match(EMAIL_REGEX) ?? []).map((e) => e.toLowerCase())),
  );

  const birthYears = new Set<string>();
  for (const line of content.split("\n")) {
    if (BIRTH_LINE_REGEX.test(line)) {
      for (const match of line.matchAll(ISO_BIRTH_DATE_REGEX)) {
        birthYears.add(match[1]);
      }
      // Drop the other ISO dates, so a "mentioned … on 2026-06-07" clause on a
      // birth line doesn't masquerade as a birth year.
      const withoutDates = line.replace(ISO_DATE_REGEX, "");
      for (const year of withoutDates.match(YEAR_REGEX) ?? []) {
        birthYears.add(year);
      }
    }
  }

  return { name, emails, birthYears: Array.from(birthYears) };
}

export interface EntityGateResult {
  ok: boolean;
  /** Human-readable list of what the rewrite dropped. */
  missing: string[];
}

/**
 * The entity-retention gate. The name, every email, and the date of birth must
 * survive the rewrite; the result must be non-empty and keep its H1.
 *
 * Emails are checked individually — each is a distinct identifier. Birth years
 * are checked as a group: a guessed DOB is often expressed as a fuzzy range or
 * shifting approximations across dream updates ("approximately 1971",
 * "1971-1976"), so we require *at least one* of the input's birth years to
 * survive — that the DOB wasn't dropped entirely — not that every year is kept.
 * Requiring all of them would reject a sensible collapse of a guessed range.
 */
export function checkEntityRetention(before: string, after: string): EntityGateResult {
  const missing: string[] = [];

  if (after.trim().length === 0) {
    return { ok: false, missing: ["entire bio is empty"] };
  }

  const wanted = extractBioEntities(before);
  const haystack = after.toLowerCase();

  if (wanted.name && !H1_REGEX.test(after)) {
    missing.push(`H1 title "${wanted.name}"`);
  }
  for (const email of wanted.emails) {
    if (!haystack.includes(email)) missing.push(`email ${email}`);
  }
  if (wanted.birthYears.length > 0 && !wanted.birthYears.some((y) => after.includes(y))) {
    missing.push(`date of birth (none of ${wanted.birthYears.join("/")} retained)`);
  }

  return { ok: missing.length === 0, missing };
}

// ── Single-bio tidy ──────────────────────────────────────────────

function bioPathFor(addressBookDir: string, slug: string): string {
  return join(addressBookDir, `${slug}${MARKDOWN_EXTENSION}`);
}

/**
 * Tidy one contact bio. Reads the file, runs the eligibility gate, calls the
 * LLM, runs the entity-retention gate, and (only if everything passes and the
 * content actually changed) snapshots + writes the result.
 */
export async function tidyBio(
  slug: string,
  deps: BioHousekeepingDeps,
  config: BioHousekeepingConfig,
  opts: { force?: boolean } = {},
): Promise<BioTidyOutcome> {
  const bioPath = bioPathFor(deps.addressBookDir, slug);
  if (!existsSync(bioPath)) {
    return { slug, status: "not-found", dreamSections: 0 };
  }

  const before = readFileSync(bioPath, "utf-8");
  const dreamSections = countDreamUpdateSections(before);

  // Eligibility gate.
  if (!opts.force && dreamSections < config.minDreamSections) {
    log.info("bio housekeeping: skipping ineligible bio", {
      slug,
      dreamSections,
      minDreamSections: config.minDreamSections,
    });
    return {
      slug,
      status: "skipped-ineligible",
      dreamSections,
      detail: `${dreamSections} dream-update section(s) < ${config.minDreamSections} required`,
    };
  }

  // LLM tidy.
  const systemPrompt = loadConsolidationPrompt(deps.strategyName, BIO_TIDY_PROMPT_FILE);
  const resolved = resolveAlias(config.modelAlias, deps.aliases);
  const provider = getProvider(resolved.target.provider);
  if (!provider) {
    log.error("bio housekeeping: provider not found", {
      slug,
      provider: resolved.target.provider,
      alias: config.modelAlias,
    });
    return { slug, status: "error", dreamSections, detail: "provider not found" };
  }

  const request: CanonicalRequest = {
    target: resolved.target,
    system: [{ text: systemPrompt }],
    messages: [{ role: "user", content: before }],
    tools: [],
    maxTokens: config.maxTokens,
    temperature: config.temperature,
    // The whole output budget is needed for the rewrite; see providers/thinking.ts.
    thinking: THINKING_MODES.minimal,
  };

  let tidied: string;
  let stopReason: StopReason | null;
  let outputTokens: number;
  try {
    const response = await provider.send(request);
    stopReason = response.stopReason;
    outputTokens = response.usage.outputTokens;
    tidied = response.content
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("\n\n")
      .trim();
  } catch (err) {
    log.error("bio housekeeping: LLM call failed", { slug, error: err });
    return { slug, status: "error", dreamSections, detail: String(err) };
  }

  if (stopReason === "max_tokens") {
    log.warn("bio housekeeping: rewrite hit the output limit — discarding it", {
      slug,
      maxTokens: config.maxTokens,
      outputTokens,
    });
    return {
      slug,
      status: "truncated",
      dreamSections,
      detail: `stopped at max_tokens (${config.maxTokens})`,
    };
  }

  if (tidied.length === 0) {
    log.warn("bio housekeeping: LLM returned an empty bio", { slug, stopReason, outputTokens });
    return { slug, status: "empty-response", dreamSections };
  }

  // Entity-retention gate.
  const gate = checkEntityRetention(before, tidied);
  if (!gate.ok) {
    log.warn("bio housekeeping: rewrite dropped must-keep entities — rejecting", {
      slug,
      missing: gate.missing,
    });
    return {
      slug,
      status: "skipped-gate",
      dreamSections,
      detail: `dropped: ${gate.missing.join("; ")}`,
    };
  }

  const normalised = tidied + "\n";
  if (normalised.trim() === before.trim()) {
    return { slug, status: "unchanged", dreamSections, beforeBytes: before.length };
  }

  // Snapshot before overwriting, then write atomically. A vault-backup failure
  // must abort the write — we never overwrite a bio without a recoverable
  // snapshot. (The vault is omitted only for validation against throwaway
  // copies; production always provides one.)
  if (deps.vault) {
    try {
      deps.vault.backup(bioPath);
    } catch (err) {
      log.error("bio housekeeping: vault backup failed — refusing to overwrite", {
        slug,
        error: err,
      });
      return {
        slug,
        status: "error",
        dreamSections,
        detail: `vault backup failed: ${String(err)}`,
      };
    }
  }
  atomicWriteFileSync(bioPath, normalised);

  // Prune this bio's version history now that a fresh snapshot exists.
  if (deps.vault && deps.prunePolicy) {
    deps.vault.prune(bioPath, deps.prunePolicy);
  }
  log.info("bio housekeeping: tidied bio", {
    slug,
    model: `${resolved.target.provider}/${resolved.target.model}`,
    dreamSections,
    beforeBytes: before.length,
    afterBytes: normalised.length,
  });
  return {
    slug,
    status: "tidied",
    dreamSections,
    beforeBytes: before.length,
    afterBytes: normalised.length,
  };
}

// ── Run (lock + iterate) ─────────────────────────────────────────

const DEFAULT_LOCK_WAIT_MS = 30 * 60 * 1000; // 30 min — wait out a long dream
const DEFAULT_LOCK_STALE_MS = 30 * 60 * 1000; // reclaim a lock held implausibly long

/** Discover contact slugs from the address-book directory (`<slug>.md`). */
function listBioSlugs(addressBookDir: string): string[] {
  if (!existsSync(addressBookDir)) return [];
  return readdirSync(addressBookDir)
    .filter((f) => f.endsWith(MARKDOWN_EXTENSION))
    .map((f) => f.slice(0, -MARKDOWN_EXTENSION.length))
    .sort();
}

/**
 * Run the bio housekeeping pass over the selected bios, holding the shared
 * housekeeping/dream lock for the duration so it never overlaps a dream.
 * Bios are processed sequentially — these are LLM calls, and serial keeps the
 * lock-held window predictable.
 */
export async function runBioHousekeeping(
  deps: BioHousekeepingDeps,
  config: BioHousekeepingConfig,
  opts: RunBioHousekeepingOptions = {},
): Promise<BioHousekeepingResult> {
  const startTime = Date.now();

  let release: (() => void) | null = null;
  if (deps.lockfilePath) {
    release = await acquireProcessLock(deps.lockfilePath, {
      holder: "housekeeping",
      waitMs: deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
      staleMs: deps.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
    });
    if (!release) {
      log.warn("bio housekeeping: could not acquire the lock within the wait budget", {
        lockfilePath: deps.lockfilePath,
      });
      return { lockHeld: true, outcomes: [], durationMs: Date.now() - startTime };
    }
  }

  try {
    const slugs = opts.slugs ?? listBioSlugs(deps.addressBookDir);
    const outcomes: BioTidyOutcome[] = [];
    for (const slug of slugs) {
      outcomes.push(await tidyBio(slug, deps, config, { force: opts.force }));
    }
    return { lockHeld: false, outcomes, durationMs: Date.now() - startTime };
  } finally {
    release?.();
  }
}
