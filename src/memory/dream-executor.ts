/**
 * Dream executor.
 *
 * Runs the dream consolidation cycle: reads short-term memory entries,
 * sends them to an LLM for distillation, and writes the results to
 * long-term memory, contact bios, and core memory.
 */

import { randomUUID } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  readdirSync,
  unlinkSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Knex } from "knex";
import { MEMORY_CHANGES_DEFAULTS } from "../constants.js";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { log } from "../lib/log.js";
import { acquireProcessLock } from "../lib/process-lock.js";
import { regenerateStaleHeadlines } from "../contacts/headline-sweep.js";
import { listContacts } from "../contacts/queries.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import { THINKING_MODES } from "../providers/thinking.js";
import type { CanonicalRequest } from "../providers/types.js";
import { createVault, type PrunePolicy, type Vault } from "../vault/index.js";
import { closeMonologues } from "../monologue/conversation.js";
import { foldIdleConversations } from "./idle-conversation-fold.js";
import {
  loadChangeRules,
  parseChangeLine,
  renderKnownChanges,
  runChangeSweep,
} from "./change-sweep.js";
import {
  listRecentMemoryChanges,
  MEMORY_CHANGE_SOURCE,
  recordMemoryChanges,
  type MemoryChangeInput,
} from "./changes-store.js";
import { loadConsolidationPrompt } from "./consolidation-prompt.js";
import { DEFAULT_CONSOLIDATION_CONFIG } from "./consolidation-executor.js";
import { appendUnfiled } from "./core-memory.js";
import { DEFAULT_LONG_TERM_CATALOG_CONFIG, renderLongTermForDream } from "./long-term-catalog.js";
import { hasErrnoCode } from "../lib/expected-errors.js";

/** The first line of a `core.md` the dream creates from nothing. */
const CORE_MEMORY_HEADER = "# Core memory\n";

// ── Types ────────────────────────────────────────────────────────

export interface DreamConfig {
  /** Model alias for dream LLM calls. */
  modelAlias: string;
  /** Temperature for dream calls. */
  temperature: number;
  /** Max tokens for the dream response. */
  maxTokens: number;
}

export const DEFAULT_DREAM_CONFIG: DreamConfig = {
  modelAlias: "fast",
  temperature: 0.2,
  maxTokens: 4096,
};

export interface DreamDeps {
  db: Knex;
  aliases: AliasMap;
  strategyName: string;
  shortTermDir: string;
  longTermDir: string;
  coreMemoryPath: string;
  addressBookDir: string;
  /**
   * Path for the dream mutex lockfile. The executor opens this with
   * `O_EXCL` before doing any work; if a stale or in-progress lockfile
   * already exists, it bails out with `lockHeld: true` rather than
   * racing a parallel dreamer. Production wiring puts this under the
   * data directory (e.g. `~/.sycamore/data/dream.lock`); tests pass a
   * temp path. Optional for backwards compatibility — when absent,
   * locking is skipped (legacy single-caller behaviour).
   */
  lockfilePath?: string;
  /**
   * Operator-owned files (`SOUL.md`, `SAFETY.md`). The change sweep (M56)
   * flags them when they mention a change and never edits them.
   */
  operatorFiles?: string[];
  /**
   * Snapshots `core.md` and each bio before the dream appends to it, and every
   * file the change sweep corrects. Absent → no snapshots (tests).
   */
  vault?: Vault;
  prunePolicy?: PrunePolicy;
}

/** The parts of {@link DreamDeps} the change sweep needs to write safely. */
export type DreamSafetyDeps = Required<Pick<DreamDeps, "operatorFiles" | "vault" | "prunePolicy">>;

/** Operator-owned files at the Sycamore root that the change sweep flags but never edits. */
const OPERATOR_FILE_NAMES = ["SOUL.md", "SAFETY.md"] as const;

/** Build {@link DreamSafetyDeps} for an agent rooted at `sycamoreRoot` (`~/.sycamore`). */
export function buildDreamSafetyDeps(
  sycamoreRoot: string,
  prunePolicy: PrunePolicy,
): DreamSafetyDeps {
  return {
    operatorFiles: OPERATOR_FILE_NAMES.map((name) => join(sycamoreRoot, name)),
    vault: createVault(sycamoreRoot),
    prunePolicy,
  };
}

/** A bio update the dream produced but couldn't file in a bio. */
interface UnfiledBioUpdate {
  contact: string;
  reason: string;
  items: string[];
}

const UNFILED_BIOS_HEADING = "## Bio updates not filed";

/**
 * The long-term section that keeps unfiled bio updates. Each contact gets
 * its own heading, with why it wasn't filed, so the facts stay findable and
 * an operator can see a contact that needs a bio.
 */
function renderUnfiledBios(updates: readonly UnfiledBioUpdate[]): string {
  const lines = [
    UNFILED_BIOS_HEADING,
    "",
    "The dream found these about people, but couldn't add them to a bio.",
  ];
  for (const update of updates) {
    lines.push("", `### ${update.contact}`, "", `Not filed: ${update.reason}.`, "");
    lines.push(...update.items);
  }
  return lines.join("\n") + "\n";
}

export interface DreamResult {
  /** Whether the dream actually ran (false if no short-term files). */
  dreamed: boolean;
  /** Number of short-term files processed. */
  filesProcessed: number;
  /** Whether long-term memory was updated. */
  longTermUpdated: boolean;
  /** Whether core memory was updated. */
  coreUpdated: boolean;
  /** Contact slugs whose bios were updated. */
  bioUpdates: string[];
  /**
   * Contacts named in bio updates that couldn't be filed (no bio file, or
   * a heading matching more than one contact). Their items are kept in the
   * run's long-term file instead, so nothing is lost.
   */
  bioUpdatesNotFiled: string[];
  /**
   * Contact slugs whose `metadata.headline` was regenerated by this
   * dream's post-bio sweep. Empty when no bios changed and every
   * cached headline was up to date.
   */
  headlinesRegenerated: string[];
  /** Change events (M56) this dream recorded. */
  changesRecorded: number;
  /** Change events the sweep at the end of this dream applied (including earlier ones). */
  changesApplied: number;
  /** Duration of the dream in milliseconds. */
  durationMs: number;
  /**
   * True when the executor refused to start because another dream is
   * already in progress (lockfile held). Distinguishes "nothing to do"
   * from "couldn't run". `dreamed` is false in both cases.
   */
  lockHeld?: boolean;
}

// ── Helpers ──────────────────────────────────────────────────────

/**
 * Read every .md file under a short-term root — M27.6 layout aware.
 *
 * Walks:
 * - files directly in `root` (pre-M27.6 grandfathered pool)
 * - .md files in each immediate subdir (`<root>/<contact_id>/*.md`)
 *
 * Returns entries with `name` as the path relative to `root`, so the
 * dream process's cleanup step (`unlinkSync(join(root, name))`) still
 * locates each file regardless of whether it lives at the root or
 * inside a contact subdir.
 */
function readShortTermFiles(root: string): { name: string; content: string }[] {
  let entries: { name: string; isDir: boolean }[];
  try {
    entries = readdirSync(root, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isDir: entry.isDirectory(),
    }));
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      log.warn("dream: can't read the short-term directory", { path: root, error });
    }
    return [];
  }

  const results: { name: string; content: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDir && entry.name.endsWith(".md")) {
      results.push({
        name: entry.name,
        content: readFileSync(join(root, entry.name), "utf-8"),
      });
    } else if (entry.isDir) {
      const subdir = join(root, entry.name);
      let subEntries: string[];
      try {
        subEntries = readdirSync(subdir);
      } catch (error) {
        log.warn("dream: can't read a short-term subdirectory, skipping it", {
          path: subdir,
          error,
        });
        continue;
      }
      for (const subName of subEntries) {
        if (!subName.endsWith(".md")) continue;
        results.push({
          name: join(entry.name, subName),
          content: readFileSync(join(subdir, subName), "utf-8"),
        });
      }
    }
  }
  return results.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Parse the dream LLM response into sections.
 * Looks for ## Long-term updates, ## Bio updates, ## Core updates and
 * ## Changes (M56). A malformed change line is logged and dropped.
 */
export function parseDreamResponse(text: string): {
  longTerm: string;
  bioUpdates: Map<string, string[]>;
  coreUpdates: string[];
  changes: MemoryChangeInput[];
} {
  const longTerm: string[] = [];
  const bioUpdates = new Map<string, string[]>();
  const coreUpdates: string[] = [];
  const changes: MemoryChangeInput[] = [];

  let currentSection: "none" | "long_term" | "bio" | "core" | "changes" = "none";
  let currentBioContact: string | null = null;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();

    // Section detection.
    if (/^##\s+long-term\s+updates/i.test(trimmed)) {
      currentSection = "long_term";
      currentBioContact = null;
      continue;
    }
    if (/^##\s+bio\s+updates/i.test(trimmed)) {
      currentSection = "bio";
      currentBioContact = null;
      continue;
    }
    if (/^##\s+core\s+updates/i.test(trimmed)) {
      currentSection = "core";
      currentBioContact = null;
      continue;
    }
    if (/^##\s+changes\s*$/i.test(trimmed)) {
      currentSection = "changes";
      currentBioContact = null;
      continue;
    }

    // Within bio section, detect contact headings (### Name).
    if (currentSection === "bio" && /^###\s+/.test(trimmed)) {
      currentBioContact = trimmed.replace(/^###\s+/, "").trim();
      if (!bioUpdates.has(currentBioContact)) {
        bioUpdates.set(currentBioContact, []);
      }
      continue;
    }

    // Accumulate content into the current section.
    switch (currentSection) {
      case "long_term":
        longTerm.push(line);
        break;
      case "bio":
        if (currentBioContact && trimmed.length > 0) {
          bioUpdates.get(currentBioContact)!.push(trimmed);
        }
        break;
      case "core":
        if (trimmed.length > 0) {
          coreUpdates.push(trimmed);
        }
        break;
      case "changes": {
        if (trimmed.length === 0) break;
        const change = parseChangeLine(trimmed);
        if (change) {
          changes.push(change);
        } else {
          log.warn("dream: dropping a malformed change line", { line: trimmed });
        }
        break;
      }
    }
  }

  return {
    longTerm: longTerm.join("\n").trim(),
    bioUpdates,
    coreUpdates,
    changes,
  };
}

/**
 * Slugify a contact name for bio file lookup.
 * Simple version — lowercase, spaces to hyphens, strip non-alphanumeric.
 */
function slugifyForLookup(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** What the dream needs from a contact row to find its bio. */
export interface BioContact {
  slug: string;
  display_name: string;
  bio_path: string | null;
}

export type BioHeadingMatch =
  | { kind: "match"; slug: string; bioFile: string }
  | { kind: "ambiguous"; slugs: string[] }
  | { kind: "none" };

function bioFileOf(contact: BioContact): string {
  return contact.bio_path ?? `${contact.slug}.md`;
}

function firstNameOf(displayName: string): string {
  return displayName.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

/**
 * Find the contact a `## Bio updates` heading means. The model heads a
 * contact by name, and doesn't always use the full one: `### Paul` for
 * Paul Faulkner. So match the full display name or the slug first, then a
 * first name, which counts only when exactly one contact has it.
 */
export function matchBioHeading(heading: string, contacts: readonly BioContact[]): BioHeadingMatch {
  const wanted = heading.trim().toLowerCase();
  const wantedSlug = slugifyForLookup(heading);

  const exact = contacts.filter(
    (contact) =>
      contact.display_name.trim().toLowerCase() === wanted || contact.slug === wantedSlug,
  );
  const candidates =
    exact.length > 0
      ? exact
      : contacts.filter((contact) => firstNameOf(contact.display_name) === wanted);

  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length > 1) {
    return { kind: "ambiguous", slugs: candidates.map((contact) => contact.slug) };
  }

  const [contact] = candidates;
  if (!contact) return { kind: "none" };
  return { kind: "match", slug: contact.slug, bioFile: bioFileOf(contact) };
}

// ── Global state helpers ─────────────────────────────────────────

async function updateGlobalDreamState(
  db: Knex,
  strategyName: string,
  filesProcessed: number,
  durationMs: number,
): Promise<void> {
  const now = new Date().toISOString();
  const state = JSON.stringify({
    last_dream_at: now,
    last_dream_duration_ms: durationMs,
    short_term_files_processed: filesProcessed,
  });

  const existing = await db("memory_strategy_state")
    .where("strategy_name", strategyName)
    .where("scope_kind", "global")
    .where("scope_id", "_global")
    .first();

  if (existing) {
    await db("memory_strategy_state")
      .where("id", existing.id as string)
      .update({ state, updated_at: now });
  } else {
    await db("memory_strategy_state").insert({
      id: randomUUID(),
      strategy_name: strategyName,
      scope_kind: "global",
      scope_id: "_global",
      state,
      updated_at: now,
    });
  }
}

// ── Lockfile ─────────────────────────────────────────────────────

/**
 * Acquire the dream mutex: a try-once `process-lock` with no stale reclaim.
 * Returns a release callback, or `null` when another dream (or housekeeping,
 * or a backup) holds it.
 *
 * The lockfile carries the shared `{ holder, pid, since }` metadata, so a
 * housekeeping waiter can tell a running dream from a crashed one. The dream
 * itself never reclaims: a stale lockfile (a dream killed outright) needs
 * the operator, `rm ~/.sycamore/data/dream.lock`, because silently taking
 * the lock from a real running dream is worse than an obvious error.
 */
async function acquireDreamLock(path: string): Promise<(() => void) | null> {
  return acquireProcessLock(path, { holder: "dream" });
}

/**
 * Overwrite a memory file, snapshotting the current version in the vault first
 * so the dream's appends can be undone like housekeeping's rewrites.
 */
function writeWithVault(deps: DreamDeps, path: string, content: string, snapshotAt: Date): void {
  if (deps.vault && existsSync(path)) deps.vault.backup(path, snapshotAt);
  atomicWriteFileSync(path, content);
  if (deps.vault && deps.prunePolicy) deps.vault.prune(path, deps.prunePolicy);
}

// ── Core executor ────────────────────────────────────────────────

/**
 * Run the dream consolidation cycle.
 *
 * Returns a result describing what happened. Does not throw —
 * errors are logged and a no-op result is returned.
 */
export async function runDream(deps: DreamDeps, config: DreamConfig): Promise<DreamResult> {
  const startTime = Date.now();
  const noopResult: DreamResult = {
    dreamed: false,
    filesProcessed: 0,
    longTermUpdated: false,
    coreUpdated: false,
    bioUpdates: [],
    bioUpdatesNotFiled: [],
    headlinesRegenerated: [],
    changesRecorded: 0,
    changesApplied: 0,
    durationMs: 0,
  };

  // Acquire the dream mutex up front. Two parallel dreamers — say a
  // systemd timer firing while an operator runs `sycamore memory dream`
  // by hand — would otherwise race on core.md and bio writes (and
  // double-consume short-term files, possibly losing data when both
  // unlink the same paths). The lockfile turns the second caller into
  // a clean `lockHeld` result instead of a corruption hazard.
  let releaseLock: (() => void) | null = null;
  if (deps.lockfilePath) {
    releaseLock = await acquireDreamLock(deps.lockfilePath);
    if (!releaseLock) {
      log.warn("dream: lockfile held — refusing to start", {
        lockfilePath: deps.lockfilePath,
      });
      return { ...noopResult, lockHeld: true };
    }
  }

  try {
    // 0. Close the inner monologue (M50), so everything it thought about
    //    since the last dream lands in `short-term/self/` and is dreamt
    //    tonight. Tying the rollover to the dream (not the clock) lets each
    //    agent's monologue follow its own dream schedule. A failure here
    //    must not cost the rest of the dream; the next dream retries.
    try {
      await closeMonologues(
        {
          db: deps.db,
          aliases: deps.aliases,
          shortTermDir: deps.shortTermDir,
          strategyName: deps.strategyName,
        },
        {
          ...DEFAULT_CONSOLIDATION_CONFIG,
          modelAlias: config.modelAlias,
          temperature: config.temperature,
          maxTokens: config.maxTokens,
        },
      );
    } catch (err) {
      log.error("dream: closing the inner monologue failed, dreaming without it", err);
    }

    // 0b. Fold idle open conversations, so a thread nobody came back to (or
    //     whose background fold after `new` failed) is dreamt tonight. The
    //     same rule as step 0: a failure here doesn't cost the dream.
    try {
      await foldIdleConversations(
        {
          db: deps.db,
          aliases: deps.aliases,
          shortTermDir: deps.shortTermDir,
          strategyName: deps.strategyName,
        },
        {
          ...DEFAULT_CONSOLIDATION_CONFIG,
          modelAlias: config.modelAlias,
          temperature: config.temperature,
          maxTokens: config.maxTokens,
        },
      );
    } catch (err) {
      log.error("dream: folding idle conversations failed, dreaming without them", err);
    }

    // 1. Read short-term files across all per-contact subdirs + any
    //    grandfathered top-level files (M27.6).
    const shortTermFiles = readShortTermFiles(deps.shortTermDir);
    if (shortTermFiles.length === 0) {
      log.info("dream: no short-term files to process");
      return noopResult;
    }

    log.info("dream: starting", { files: shortTermFiles.length });

    // 2. What long-term memory already holds, for dedup context: the topic
    //    index and recent dailies (M49), not every file, so this stays bounded
    //    however large the library grows.
    const existingLongTerm = renderLongTermForDream(
      deps.longTermDir,
      DEFAULT_LONG_TERM_CATALOG_CONFIG,
    );

    // 3. Build the concatenated short-term content.
    const shortTermContent = shortTermFiles.map((file) => file.content.trim()).join("\n\n---\n\n");

    // 4. Load the dream prompt and send to LLM. Local-time variables
    //    (current_date, current_datetime, timezone, utc_offset) are
    //    injected automatically by loadConsolidationPrompt.
    const recentSince = new Date(
      Date.now() - MEMORY_CHANGES_DEFAULTS.RECENT_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();
    const recentChanges = await listRecentMemoryChanges(deps.db, recentSince);
    const systemPrompt = loadConsolidationPrompt(deps.strategyName, "dream-prompt.md", {
      existing_long_term: existingLongTerm,
      change_rules: loadChangeRules(deps.strategyName),
      recent_changes: renderKnownChanges(recentChanges),
    });

    const resolved = resolveAlias(config.modelAlias, deps.aliases);
    const provider = getProvider(resolved.target.provider);
    if (!provider) {
      log.error("dream: provider not found", {
        provider: resolved.target.provider,
        alias: config.modelAlias,
      });
      return noopResult;
    }

    const request: CanonicalRequest = {
      target: resolved.target,
      system: [{ text: systemPrompt }],
      messages: [{ role: "user", content: shortTermContent }],
      tools: [],
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      thinking: THINKING_MODES.minimal,
    };

    log.debug("dream: sending LLM request", {
      shortTermFiles: shortTermFiles.length,
      model: `${resolved.target.provider}/${resolved.target.model}`,
    });

    const response = await provider.send(request);

    const textBlocks = response.content.filter((block) => block.type === "text");
    const dreamText = textBlocks
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n\n");

    if (dreamText.trim().length === 0) {
      log.warn("dream: LLM returned empty response");
      return noopResult;
    }

    // A reply cut off at max_tokens covers only part of the input, and its
    // last section is unfinished. Writing it and then deleting short-term
    // would lose whatever it didn't reach, so write nothing and keep the
    // input for the next dream.
    if (response.stopReason === "max_tokens") {
      log.warn("dream: reply was cut off at max_tokens; writing nothing, keeping short-term", {
        shortTermFiles: shortTermFiles.length,
        maxTokens: config.maxTokens,
        outputTokens: response.usage.outputTokens,
      });
      return noopResult;
    }

    // 5. Parse the response into sections.
    const parsed = parseDreamResponse(dreamText);

    // One instant stamps every vault snapshot this run takes, so undoing a bad
    // dream is "restore each file to version T".
    const snapshotAt = new Date();

    // 6. Record change events (M56) before any memory file is written. If
    //    recording fails, the dream fails with nothing written and the
    //    short-term batch kept, so the next dream retries it whole. Recording
    //    is idempotent (an event already recorded is skipped), so a retry
    //    after a partial recording is safe. The sweep that applies them runs
    //    later, after the writes.
    const recorded = await recordMemoryChanges(deps.db, parsed.changes, MEMORY_CHANGE_SOURCE.dream);
    const changesRecorded = recorded.length;
    if (recorded.length > 0) {
      log.info("dream: change events recorded", {
        changes: recorded.map((change) => change.summary),
      });
    }

    // 7. Write long-term updates. A new file per run needs no snapshot: undoing
    //    it is deleting the file. Each dream run gets its own timestamped file,
    //    so the next dream sees all previous runs as existing long-term
    //    content and deduplication works naturally. Long-term compaction
    //    (M19.3) can merge and trim files later.
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const ltFilename = `${timestamp}-dream.md`;
    const ltFile = join(deps.longTermDir, ltFilename);
    let longTermUpdated = false;
    let dailyPath: string | null = null;
    if (parsed.longTerm.length > 0) {
      mkdirSync(deps.longTermDir, { recursive: true });
      writeFileSync(ltFile, parsed.longTerm + "\n", "utf-8");
      dailyPath = ltFile;

      longTermUpdated = true;
      log.info("dream: long-term memory updated", { file: ltFilename });
    }

    // 8. Write core updates under `## Unfiled` (M49 phase 3). Core housekeeping
    // files them into their sections later; until then the agent still sees them.
    let coreUpdated = false;
    if (parsed.coreUpdates.length > 0) {
      const bullets = parsed.coreUpdates.map((line) =>
        line.startsWith("- ") ? line : `- ${line}`,
      );
      const existing = existsSync(deps.coreMemoryPath)
        ? readFileSync(deps.coreMemoryPath, "utf-8")
        : CORE_MEMORY_HEADER;
      writeWithVault(deps, deps.coreMemoryPath, appendUnfiled(existing, bullets), snapshotAt);
      coreUpdated = true;
      log.info("dream: core memory updated", { items: parsed.coreUpdates.length });
    }

    // 9. Write bio updates. One that can't be filed (an ambiguous heading, or
    //    no bio file) is kept for step 10 rather than dropped: its short-term
    //    input is about to be deleted.
    const bioUpdateSlugs: string[] = [];
    const unfiledBios: UnfiledBioUpdate[] = [];
    const contacts: BioContact[] = parsed.bioUpdates.size > 0 ? await listContacts(deps.db) : [];
    for (const [contactName, items] of parsed.bioUpdates) {
      if (items.length === 0) continue;

      const match = matchBioHeading(contactName, contacts);
      if (match.kind === "ambiguous") {
        log.warn("dream: bio heading matches more than one contact, keeping it in long-term", {
          contact: contactName,
          candidates: match.slugs.join(", "),
        });
        unfiledBios.push({
          contact: contactName,
          reason: `matches more than one contact (${match.slugs.join(", ")})`,
          items,
        });
        continue;
      }
      // No contact row matched: fall back to a bio file named after the heading.
      const slug = match.kind === "match" ? match.slug : slugifyForLookup(contactName);
      const bioFile = match.kind === "match" ? match.bioFile : `${slug}.md`;
      const bioPath = join(deps.addressBookDir, bioFile);

      if (existsSync(bioPath)) {
        const existing = readFileSync(bioPath, "utf-8");
        const additions = items.join("\n");
        const today = new Date().toISOString().slice(0, 10);
        writeWithVault(
          deps,
          bioPath,
          existing.trimEnd() + `\n\n## Dream updates (${today})\n\n` + additions + "\n",
          snapshotAt,
        );
        bioUpdateSlugs.push(slug);
        log.info("dream: bio updated", { contact: contactName, slug, items: items.length });
      } else {
        log.warn("dream: bio file not found for contact, keeping it in long-term", {
          contact: contactName,
          slug,
          expected: bioPath,
        });
        unfiledBios.push({ contact: contactName, reason: `no bio file at ${bioFile}`, items });
      }
    }

    // 10. Keep bio updates that couldn't be filed in this run's long-term
    //     file, so retiring the short-term batch doesn't lose them.
    if (unfiledBios.length > 0) {
      mkdirSync(deps.longTermDir, { recursive: true });
      const section = renderUnfiledBios(unfiledBios);
      const existing =
        dailyPath === null ? "" : readFileSync(dailyPath, "utf-8").trimEnd() + "\n\n";
      writeFileSync(ltFile, existing + section, "utf-8");
      dailyPath = ltFile;
      log.info("dream: kept bio updates that couldn't be filed in long-term", {
        file: ltFilename,
        contacts: unfiledBios.map((bio) => bio.contact),
      });
    }

    // 11. Change events (M56): correct the memory that still says what
    //     stopped being true. Runs after the writes above, under the dream
    //     lock, and skips tonight's daily (it's the new truth). Events are
    //     already recorded (step 6), so a failure here leaves them pending
    //     for the next dream and must not cost the rest of this one.
    let changesApplied = 0;
    try {
      const sweep = await runChangeSweep(
        {
          db: deps.db,
          aliases: deps.aliases,
          strategyName: deps.strategyName,
          memoryDir: dirname(deps.coreMemoryPath),
          addressBookDir: deps.addressBookDir,
          operatorFiles: deps.operatorFiles ?? [],
          skipPaths: dailyPath ? [dailyPath] : [],
          vault: deps.vault,
          prunePolicy: deps.prunePolicy,
        },
        { modelAlias: config.modelAlias, temperature: config.temperature, dryRun: false },
      );
      changesApplied = sweep.applied;
      if (sweep.changes.length > 0 || sweep.tooBroad.length > 0) {
        log.info("dream: change sweep", {
          changes: sweep.changes.length,
          applied: sweep.applied,
          failed: sweep.failed,
          tooBroad: sweep.tooBroad.length,
          filesEdited: sweep.files.filter((file) => file.edits.length > 0).length,
        });
      }
    } catch (err) {
      log.error("dream: change sweep failed, pending events will be retried", err);
    }

    // 12. Sweep contact headlines. After bio writes settle, regenerate
    //    `metadata.headline` for any contact whose bio is newer than
    //    its cached `headline_generated_at`, or whose headline is
    //    missing (e.g. an agent tool NULL'd it during the day, or
    //    this is the first dream after the schema landed). Per-contact
    //    failures are logged inside the sweep helper — one stuck LLM
    //    call shouldn't tank the rest of the dream.
    let headlinesRegenerated: string[] = [];
    try {
      const sweep = await regenerateStaleHeadlines({
        db: deps.db,
        aliases: deps.aliases,
        modelAlias: config.modelAlias,
        addressBookDir: deps.addressBookDir,
      });
      headlinesRegenerated = sweep.regenerated;
      if (sweep.regenerated.length > 0 || sweep.failed.length > 0) {
        log.info("dream: headline sweep", {
          considered: sweep.considered,
          regenerated: sweep.regenerated.length,
          failed: sweep.failed.length,
        });
      }
    } catch (err) {
      // The sweep already swallows per-contact errors, so a thrown
      // here means something structural (DB down, etc.). Log and let
      // the rest of the dream complete.
      log.warn("dream: headline sweep failed", { error: err });
    }

    // 13. Delete processed short-term files — only if the dream actually
    //    produced something. If parsing found nothing (empty response,
    //    header mismatch, prompt regression), leaving short-term in place
    //    means the next dream gets another chance rather than silently
    //    losing the content. A legitimate "nothing durable to record"
    //    outcome — where the LLM actively decides there's no long-term,
    //    core, or bio content worth keeping — is vanishingly rare; the
    //    conservative default of keeping short-term is safer than the
    //    destructive one.
    //
    //    "Produced something" means something was actually written, not
    //    just parsed. Every parsed output either landed or is kept: bio
    //    updates that couldn't be filed are in the long-term file (step 10),
    //    and a failure to record change events ended the run before this
    //    point (step 6). So once anything was written, nothing the reply held
    //    is lost by retiring its input.
    const keptUnfiledBios = unfiledBios.length > 0;
    const wroteOutput =
      longTermUpdated ||
      coreUpdated ||
      bioUpdateSlugs.length > 0 ||
      keptUnfiledBios ||
      changesRecorded > 0;

    if (wroteOutput) {
      for (const file of shortTermFiles) {
        unlinkSync(join(deps.shortTermDir, file.name));
      }
      log.info("dream: cleared short-term files", { count: shortTermFiles.length });
    } else {
      log.warn(
        "dream: nothing was written (no parseable content, or none of it could be applied); " +
          "leaving short-term files in place for the next dream cycle",
        {
          shortTermFiles: shortTermFiles.length,
          responseLength: dreamText.length,
        },
      );
    }

    // 14. Update global strategy state.
    const durationMs = Date.now() - startTime;
    await updateGlobalDreamState(deps.db, deps.strategyName, shortTermFiles.length, durationMs);

    log.info("dream: complete", {
      filesProcessed: shortTermFiles.length,
      longTermUpdated,
      coreUpdated,
      bioUpdates: bioUpdateSlugs,
      bioUpdatesNotFiled: unfiledBios.map((bio) => bio.contact),
      headlinesRegenerated,
      changesRecorded,
      changesApplied,
      durationMs,
      usage: {
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      },
    });

    return {
      dreamed: true,
      filesProcessed: shortTermFiles.length,
      longTermUpdated,
      coreUpdated,
      bioUpdates: bioUpdateSlugs,
      bioUpdatesNotFiled: unfiledBios.map((bio) => bio.contact),
      headlinesRegenerated,
      changesRecorded,
      changesApplied,
      durationMs,
    };
  } catch (err) {
    log.error("dream: failed", { error: err });
    return { ...noopResult, durationMs: Date.now() - startTime };
  } finally {
    if (releaseLock) releaseLock();
  }
}
