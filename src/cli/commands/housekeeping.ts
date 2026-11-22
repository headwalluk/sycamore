/**
 * Housekeeping commands.
 *
 * `sycamore housekeeping` runs the memory-tidy passes: the bio tidy (M42 —
 * collapses accreted `## Dream updates` sections in a contact bio) and core
 * maintenance (M49 phase 3: file `## Unfiled` facts into sections and keep
 * `core.md` under its budget). Which domains run is set by
 * `[housekeeping].targets` (default `["bios"]`); `--target` overrides it for a
 * one-off. Normally fired by the `sycamore-housekeeping.timer` systemd unit just
 * after the dream; this command lets the operator run it (or preview it) by hand.
 *
 *   sycamore housekeeping                          — run the configured targets
 *   sycamore housekeeping --target core            — run only core maintenance
 *   sycamore housekeeping --target core --refile-section "Heading"
 *                                                  — move a section into ## Unfiled first
 *   sycamore housekeeping --contact paul-faulkner  — restrict the bio tidy
 *   sycamore housekeeping --dry-run                — preview eligibility, no LLM
 *   sycamore housekeeping --force                  — ignore enabled flag + eligibility
 *   sycamore housekeeping --address-book <dir>     — bio tidy on a copy (testing)
 *   sycamore housekeeping --target core --memory-dir <dir> --force
 *                                                  — core maintenance on a copy (testing)
 */

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Command } from "commander";
import type { Knex } from "knex";
import { resolveDirectories, expandPath } from "../../directories.js";
import { loadTomlConfig, type SycamoreTomlConfig } from "../../config/toml.js";
import { buildAliasMap, resolveAlias, type AliasMap } from "../../providers/aliases.js";
import { initProviders } from "../../providers/init.js";
import { createVault } from "../../vault/index.js";
import { createCliDb } from "../db.js";
import {
  BACKUP_DEFAULTS,
  COMPONENTS_DEFAULTS,
  CORE_DEFAULTS,
  HOUSEKEEPING_DEFAULTS,
  MEMORY_DEFAULTS,
  VAULT_DEFAULTS,
} from "../../constants.js";
import { estimateTokens } from "../../memory/token-estimator.js";
import {
  countDreamUpdateSections,
  extractBioEntities,
  runBioHousekeeping,
  type BioHousekeepingConfig,
  type BioHousekeepingDeps,
} from "../../memory/bio-housekeeping-executor.js";
import {
  extractCoreEntities,
  runCoreHousekeeping,
  type CoreHousekeepingConfig,
  type CoreHousekeepingDeps,
} from "../../memory/core-housekeeping-executor.js";
import { parseCore } from "../../memory/core-memory.js";
import {
  isTopicFile,
  selectBatch,
  runLongTermDecant,
  MAX_DAILY_FAILED_RUNS,
  type LongTermDecantConfig,
  type LongTermDecantDeps,
} from "../../memory/long-term-decant.js";
import {
  pruneEphemeralConversations,
  pruneFinalizedMonologues,
  pruneTerminalPrograms,
} from "../../programs/housekeeping.js";
import { pruneShellOutputBuffers } from "../../tools/shell-exec/output-buffer.js";
import { CAPTURE_DEFAULTS, SHELL_OUTPUT_DEFAULTS } from "../../constants.js";
import { pruneFilesOlderThan } from "../../lib/prune-old-files.js";
import { pruneEditorLeftovers } from "../../lib/prune-editor-leftovers.js";
import { sweepSelfNotes } from "../../monologue/housekeeping.js";
import { config } from "../../config/index.js";
import { buildMirrorDeps } from "../../backup/index.js";
import { describeBackupTarget, runBackupTarget } from "../../backup/housekeeping.js";
import { runComponentsTarget } from "../../components/housekeeping.js";

const MARKDOWN_EXTENSION = ".md";
const CORE_FILENAME = "core.md";
const LONG_TERM_SUBDIR = "long-term";
const KNOWN_TARGETS = [
  "bios",
  "core",
  "long_term",
  "conversations",
  "programs",
  "shell_output",
  "captures",
  "self_notes",
  "tempfiles",
  BACKUP_DEFAULTS.HOUSEKEEPING_TARGET,
  COMPONENTS_DEFAULTS.HOUSEKEEPING_TARGET,
];

interface HousekeepingOptions {
  contact: string[];
  target: string[];
  addressBook?: string;
  memoryDir?: string;
  longTermDir?: string;
  model?: string;
  force?: boolean;
  dryRun?: boolean;
  retrySetAside?: boolean;
  refileSection?: string;
}

/** Accumulate a repeatable option into an array. */
function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function listBioSlugs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(MARKDOWN_EXTENSION))
    .map((f) => f.slice(0, -MARKDOWN_EXTENSION.length))
    .sort();
}

function buildBioConfig(
  toml: SycamoreTomlConfig,
  model: string | undefined,
): BioHousekeepingConfig {
  return {
    modelAlias: model ?? toml.housekeeping.model ?? HOUSEKEEPING_DEFAULTS.MODEL_ALIAS,
    temperature: toml.housekeeping.temperature ?? HOUSEKEEPING_DEFAULTS.TEMPERATURE,
    maxTokens: toml.housekeeping.max_tokens ?? HOUSEKEEPING_DEFAULTS.MAX_TOKENS,
    minDreamSections:
      toml.housekeeping.min_dream_sections ?? HOUSEKEEPING_DEFAULTS.MIN_DREAM_SECTIONS,
  };
}

function buildCoreConfig(
  toml: SycamoreTomlConfig,
  model: string | undefined,
): CoreHousekeepingConfig {
  return {
    modelAlias: model ?? toml.housekeeping.model ?? HOUSEKEEPING_DEFAULTS.MODEL_ALIAS,
    temperature: toml.housekeeping.temperature ?? HOUSEKEEPING_DEFAULTS.TEMPERATURE,
    maxTokens: toml.housekeeping.max_tokens ?? HOUSEKEEPING_DEFAULTS.MAX_TOKENS,
    budgetTokens: toml.memory.core?.max_tokens ?? CORE_DEFAULTS.BUDGET_TOKENS,
    unfiledBatchSize: CORE_DEFAULTS.UNFILED_BATCH_SIZE,
  };
}

function buildLongTermConfig(
  toml: SycamoreTomlConfig,
  model: string | undefined,
): LongTermDecantConfig {
  return {
    modelAlias: model ?? toml.housekeeping.model ?? HOUSEKEEPING_DEFAULTS.MODEL_ALIAS,
    temperature: toml.housekeeping.temperature ?? HOUSEKEEPING_DEFAULTS.TEMPERATURE,
    maxTokens: toml.housekeeping.rollup_max_tokens ?? HOUSEKEEPING_DEFAULTS.ROLLUP_MAX_TOKENS,
    maxDailyFiles:
      toml.memory.long_term?.max_daily_files ?? MEMORY_DEFAULTS.LONG_TERM_MAX_DAILY_FILES,
    decantBatchSize:
      toml.memory.long_term?.decant_batch_size ?? MEMORY_DEFAULTS.LONG_TERM_DECANT_BATCH_SIZE,
    miscPromoteBullets:
      toml.memory.long_term?.misc_promote_bullets ?? MEMORY_DEFAULTS.LONG_TERM_MISC_PROMOTE_BULLETS,
    topicMaxTokens:
      toml.memory.long_term?.topic_max_tokens ?? MEMORY_DEFAULTS.LONG_TERM_TOPIC_MAX_TOKENS,
  };
}

// ── Bio target ───────────────────────────────────────────────────

async function runBioTarget(
  opts: HousekeepingOptions,
  dirs: ReturnType<typeof resolveDirectories>,
  toml: SycamoreTomlConfig,
  aliases: AliasMap,
): Promise<void> {
  const addressBookDir = opts.addressBook
    ? expandPath(opts.addressBook, homedir())
    : dirs.addressBook;
  const config = buildBioConfig(toml, opts.model);
  const slugs = opts.contact.length > 0 ? opts.contact : listBioSlugs(addressBookDir);

  if (slugs.length === 0) {
    console.log(`Bios: none found in ${addressBookDir}.\n`);
    return;
  }

  // The vault only versions files under ~/.sycamore. An --address-book override
  // is a testing path (copies outside the root), so skip the vault for it.
  const useVault = !opts.addressBook;
  if (!useVault) console.log("(--address-book override: vault versioning is off for this run)");

  const deps: BioHousekeepingDeps = {
    aliases,
    strategyName: toml.memory.strategy ?? "standard-2026-04",
    addressBookDir,
    lockfilePath: `${dirs.data}/dream.lock`,
    ...(useVault
      ? {
          vault: createVault(dirs.sycamore),
          prunePolicy: {
            retentionDays: toml.vault.retention_days ?? VAULT_DEFAULTS.RETENTION_DAYS,
            minKeep: toml.vault.min_keep ?? VAULT_DEFAULTS.MIN_KEEP,
          },
        }
      : {}),
  };

  const target = resolveAlias(config.modelAlias, aliases).target;
  console.log(
    `Bios — model ${config.modelAlias} → ${target.provider}/${target.model}, ${slugs.length} bio(s):`,
  );
  const result = await runBioHousekeeping(deps, config, {
    slugs: opts.contact.length > 0 ? opts.contact : undefined,
    force: opts.force,
  });
  if (result.lockHeld) {
    console.log("  could not acquire the lock (a dream or another housekeeping run is active).\n");
    return;
  }
  for (const o of result.outcomes) {
    const sizes =
      o.beforeBytes !== undefined && o.afterBytes !== undefined
        ? ` (${o.beforeBytes} → ${o.afterBytes} bytes)`
        : "";
    console.log(`  ${o.slug}: ${o.status}${sizes}${o.detail ? ` — ${o.detail}` : ""}`);
  }
  console.log(`  done in ${result.durationMs}ms.\n`);
}

function previewBio(
  opts: HousekeepingOptions,
  dirs: ReturnType<typeof resolveDirectories>,
  minDreamSections: number,
): void {
  const addressBookDir = opts.addressBook
    ? expandPath(opts.addressBook, homedir())
    : dirs.addressBook;
  const slugs = opts.contact.length > 0 ? opts.contact : listBioSlugs(addressBookDir);
  console.log(`Bios (eligibility ≥ ${minDreamSections} dream sections):`);
  if (slugs.length === 0) {
    console.log(`  none found in ${addressBookDir}.\n`);
    return;
  }
  for (const slug of slugs) {
    const path = join(addressBookDir, `${slug}${MARKDOWN_EXTENSION}`);
    if (!existsSync(path)) {
      console.log(`  ${slug}: not found`);
      continue;
    }
    const content = readFileSync(path, "utf-8");
    const sections = countDreamUpdateSections(content);
    const eligible = opts.force || sections >= minDreamSections;
    const entities = extractBioEntities(content);
    console.log(
      `  ${slug}: ${sections} dream section(s) → ${eligible ? "ELIGIBLE" : "skip"}` +
        ` | must-keep: ${entities.emails.length} email(s)` +
        `${entities.birthYears.length > 0 ? `, DOB ${entities.birthYears.join("/")}` : ""}`,
    );
  }
  console.log("");
}

// ── Core target ──────────────────────────────────────────────────

function coreMemoryPathFor(
  opts: HousekeepingOptions,
  dirs: ReturnType<typeof resolveDirectories>,
): string {
  const memDir = opts.memoryDir ? expandPath(opts.memoryDir, homedir()) : dirs.memory;
  return join(memDir, CORE_FILENAME);
}

async function runCoreTarget(
  opts: HousekeepingOptions,
  dirs: ReturnType<typeof resolveDirectories>,
  toml: SycamoreTomlConfig,
  aliases: AliasMap,
): Promise<void> {
  const coreMemoryPath = coreMemoryPathFor(opts, dirs);
  const config = buildCoreConfig(toml, opts.model);
  const strategyName = toml.memory.strategy ?? "standard-2026-04";

  if (!existsSync(coreMemoryPath)) {
    console.log(`Core: no core.md at ${coreMemoryPath}.\n`);
    return;
  }

  // A --memory-dir override is offline validation against a copy: no vault
  // (outside the root) and no DB state. Demoted material is written next to the
  // copy (its long-term/ subdirectory, or --long-term-dir) so it can be decanted
  // on the copy too.
  const offline = !!opts.memoryDir;
  if (offline) console.log("(--memory-dir override: vault + DB state are off for this run)");
  const longTermDir = opts.longTermDir
    ? expandPath(opts.longTermDir, homedir())
    : join(dirname(coreMemoryPath), LONG_TERM_SUBDIR);
  if (!existsSync(longTermDir)) mkdirSync(longTermDir, { recursive: true });

  const db: Knex | undefined = offline ? undefined : createCliDb();
  try {
    const deps: CoreHousekeepingDeps = {
      db,
      aliases,
      strategyName,
      coreMemoryPath,
      longTermDir,
      lockfilePath: `${dirs.data}/dream.lock`,
      ...(offline
        ? {}
        : {
            vault: createVault(dirs.sycamore),
            prunePolicy: {
              retentionDays: toml.vault.retention_days ?? VAULT_DEFAULTS.RETENTION_DAYS,
              minKeep: toml.vault.min_keep ?? VAULT_DEFAULTS.MIN_KEEP,
            },
          }),
    };

    const target = resolveAlias(config.modelAlias, aliases).target;
    console.log(`Core — model ${config.modelAlias} → ${target.provider}/${target.model}:`);
    const result = await runCoreHousekeeping(deps, config, {
      refileSection: opts.refileSection,
    });
    if (result.lockHeld) {
      console.log(
        "  could not acquire the lock (a dream or another housekeeping run is active).\n",
      );
      return;
    }
    const o = result.outcome;
    console.log(
      `  core.md: ${o.status} (${o.beforeTokens} → ${o.afterTokens} tokens, budget ${o.budgetTokens})` +
        `${o.detail ? ` — ${o.detail}` : ""}`,
    );
    if (o.status !== "unchanged" && o.status !== "not-found") {
      console.log(
        `  filed ${o.filed}, demoted ${o.demoted}, dropped ${o.dropped}, ${o.unfiledLeft} still unfiled`,
      );
      if (o.sectionsMerged.length > 0) console.log(`  merged into: ${o.sectionsMerged.join(", ")}`);
      if (o.sectionsCreated.length > 0)
        console.log(`  new sections: ${o.sectionsCreated.join(", ")}`);
      if (o.sectionsDemoted.length > 0) {
        console.log(`  moved to long-term: ${o.sectionsDemoted.join(", ")}`);
      }
      if (o.demotionFile) {
        console.log(
          `  demoted material: ${join(longTermDir, o.demotionFile)} (filed by long_term)`,
        );
      }
    }
    console.log(`  done in ${result.durationMs}ms.\n`);
  } finally {
    if (db) await db.destroy();
  }
}

function previewCore(
  opts: HousekeepingOptions,
  dirs: ReturnType<typeof resolveDirectories>,
  toml: SycamoreTomlConfig,
): void {
  const coreMemoryPath = coreMemoryPathFor(opts, dirs);
  const budgetTokens = toml.memory.core?.max_tokens ?? CORE_DEFAULTS.BUDGET_TOKENS;
  console.log(`Core (budget ${budgetTokens} tokens):`);
  if (!existsSync(coreMemoryPath)) {
    console.log(`  no core.md at ${coreMemoryPath}.\n`);
    return;
  }
  const content = readFileSync(coreMemoryPath, "utf-8");
  const currentTokens = estimateTokens(content);
  const doc = parseCore(content);
  const keptSections = doc.sections.filter((section) => section.keep).length;
  const isOverBudget = currentTokens > budgetTokens;
  const hasWork = doc.unfiled.length > 0 || isOverBudget;
  const entities = extractCoreEntities(content);
  console.log(
    `  core.md: ${currentTokens} tokens, ${doc.sections.length} section(s) (${keptSections} kept),` +
      ` ${doc.unfiled.length} unfiled` +
      `${isOverBudget ? `, ${currentTokens - budgetTokens} over budget` : ""}` +
      ` → ${hasWork ? "WORK TO DO" : "nothing to do"}` +
      ` | must-keep: ${entities.emails.length} email(s), ${entities.urls.length} url(s)`,
  );
  console.log("");
}

// ── Long-term rollup target (M42.3 — topic-decant) ───────────────

function longTermDirFor(
  opts: HousekeepingOptions,
  dirs: ReturnType<typeof resolveDirectories>,
): string {
  if (opts.longTermDir) return expandPath(opts.longTermDir, homedir());
  return join(dirs.memory, LONG_TERM_SUBDIR);
}

async function runLongTermTarget(
  opts: HousekeepingOptions,
  dirs: ReturnType<typeof resolveDirectories>,
  toml: SycamoreTomlConfig,
  aliases: AliasMap,
): Promise<void> {
  const longTermDir = longTermDirFor(opts, dirs);
  const config = buildLongTermConfig(toml, opts.model);
  const strategyName = toml.memory.strategy ?? "standard-2026-04";

  if (!existsSync(longTermDir)) {
    console.log(`Long-term: no directory at ${longTermDir}.\n`);
    return;
  }

  // A --long-term-dir override is offline validation against a copy: no vault
  // (outside the root) and no DB state (don't read/pollute production state).
  const offline = !!opts.longTermDir;
  if (offline) console.log("(--long-term-dir override: vault + state are off for this run)");

  const db: Knex | undefined = offline ? undefined : createCliDb();
  try {
    const deps: LongTermDecantDeps = {
      db,
      aliases,
      strategyName,
      longTermDir,
      lockfilePath: `${dirs.data}/dream.lock`,
      ...(offline
        ? {}
        : {
            vault: createVault(dirs.sycamore),
            prunePolicy: {
              retentionDays: toml.vault.retention_days ?? VAULT_DEFAULTS.RETENTION_DAYS,
              minKeep: toml.vault.min_keep ?? VAULT_DEFAULTS.MIN_KEEP,
            },
          }),
    };

    const target = resolveAlias(config.modelAlias, aliases).target;
    console.log(
      `Long-term — model ${config.modelAlias} → ${target.provider}/${target.model}` +
        ` (keep ~${config.maxDailyFiles} dailies, decant ${config.decantBatchSize}/run):`,
    );
    const result = await runLongTermDecant(deps, config, {
      force: opts.force,
      retrySetAside: opts.retrySetAside,
    });
    if (result.lockHeld) {
      console.log(
        "  could not acquire the lock (a dream or another housekeeping run is active).\n",
      );
      return;
    }
    const o = result.outcome;
    console.log(
      `  ${o.status}: filed ${o.dailiesConsumed.length} daily(s) → wrote ${o.topicsWritten.length} topic file(s)` +
        ` (${o.sectionsMerged} section(s) merged, ${o.sectionsDropped} dropped, ${o.sectionsLeft} left)` +
        `${o.dailiesRemaining > 0 ? `, ${o.dailiesRemaining} daily(s) remain` : ""}` +
        `${o.detail ? `: ${o.detail}` : ""}`,
    );
    if (o.topicsWritten.length > 0) console.log(`  topics: ${o.topicsWritten.join(", ")}`);
    if (o.topicsSplit.length > 0) console.log(`  split: ${o.topicsSplit.join(", ")}`);
    if (o.dailiesSetAside.length > 0) {
      console.log(
        `  set aside after ${MAX_DAILY_FAILED_RUNS} failed runs: ${o.dailiesSetAside.join(", ")}` +
          "\n  (retry with --retry-set-aside once the cause is fixed)",
      );
    }
    console.log(`  done in ${result.durationMs}ms.\n`);
  } finally {
    if (db) await db.destroy();
  }
}

function previewLongTerm(
  opts: HousekeepingOptions,
  dirs: ReturnType<typeof resolveDirectories>,
  config: LongTermDecantConfig,
): void {
  const longTermDir = longTermDirFor(opts, dirs);
  console.log(
    `Long-term (keep ~${config.maxDailyFiles} dailies; decant oldest ${config.decantBatchSize} when over):`,
  );
  if (!existsSync(longTermDir)) {
    console.log(`  no directory at ${longTermDir}.\n`);
    return;
  }
  const names = readdirSync(longTermDir).filter((f) => f.endsWith(MARKDOWN_EXTENSION));
  const topics = names.filter(isTopicFile);
  const { batch, remaining, dailyCount } = selectBatch(
    names,
    config.maxDailyFiles,
    config.decantBatchSize,
    { force: opts.force },
  );
  const range = batch.length > 0 ? ` (${batch[0]} … ${batch[batch.length - 1]})` : "";
  const verdict =
    batch.length > 0
      ? `would decant ${batch.length}${range}, ${remaining} would remain`
      : `at or below the keep threshold — would skip`;
  console.log(`  ${dailyCount} daily file(s), ${topics.length} topic file(s) | ${verdict}`);
  console.log("");
}

// ── Deterministic DB-prune sweeps (M46.2) ────────────────────────

async function previewConversationsPrune(
  retentionDays: number,
  monologueRetentionDays: number,
): Promise<void> {
  const db = createCliDb();
  try {
    const r = await pruneEphemeralConversations(db, { retentionDays, dryRun: true });
    const m = await pruneFinalizedMonologues(db, {
      retentionDays: monologueRetentionDays,
      dryRun: true,
    });
    console.log(
      `  conversations: ${r.eligible} ephemeral conversation(s) older than ${retentionDays}d ` +
        `and ${m.eligible} finalised monologue(s) older than ${monologueRetentionDays}d would be reaped\n`,
    );
  } finally {
    await db.destroy();
  }
}

async function runConversationsPrune(
  retentionDays: number,
  monologueRetentionDays: number,
): Promise<void> {
  const db = createCliDb();
  try {
    const r = await pruneEphemeralConversations(db, { retentionDays, dryRun: false });
    const skipped = r.skipped > 0 ? `, skipped ${r.skipped}` : "";
    console.log(
      `  conversations: reaped ${r.conversationsRemoved} ephemeral conversation(s) ` +
        `(${r.turnsRemoved} turn(s), ${r.runsUnlinked} run ref(s) unlinked${skipped})`,
    );
    const m = await pruneFinalizedMonologues(db, {
      retentionDays: monologueRetentionDays,
      dryRun: false,
    });
    const monologueSkipped = m.skipped > 0 ? `, skipped ${m.skipped}` : "";
    console.log(
      `  conversations: reaped ${m.conversationsRemoved} finalised monologue(s) ` +
        `(${m.turnsRemoved} turn(s)${monologueSkipped})\n`,
    );
  } finally {
    await db.destroy();
  }
}

async function previewProgramsPrune(retentionDays: number): Promise<void> {
  const db = createCliDb();
  try {
    const r = await pruneTerminalPrograms(db, { retentionDays, dryRun: true });
    console.log(
      `  programs: ${r.eligible} terminal program(s) older than ${retentionDays}d would be reaped\n`,
    );
  } finally {
    await db.destroy();
  }
}

async function runProgramsPrune(retentionDays: number): Promise<void> {
  const db = createCliDb();
  try {
    const r = await pruneTerminalPrograms(db, { retentionDays, dryRun: false });
    console.log(
      `  programs: reaped ${r.programsRemoved} terminal program(s), ${r.runsRemoved} run(s)\n`,
    );
  } finally {
    await db.destroy();
  }
}

async function previewShellOutputPrune(dir: string, retentionHours: number): Promise<void> {
  const r = await pruneShellOutputBuffers(dir, { retentionHours, dryRun: true });
  console.log(
    `  shell_output: ${r.eligible} buffered output file(s) older than ${retentionHours}h would be reaped\n`,
  );
}

async function runShellOutputPrune(dir: string, retentionHours: number): Promise<void> {
  const r = await pruneShellOutputBuffers(dir, { retentionHours, dryRun: false });
  const kb = Math.round(r.bytesFreed / 1024);
  console.log(`  shell_output: reaped ${r.removed} buffered output file(s) (${kb} KB)\n`);
}

async function previewCapturesPrune(dir: string, retentionHours: number): Promise<void> {
  const r = await pruneFilesOlderThan(dir, { retentionHours, dryRun: true, label: "captures" });
  console.log(
    `  captures: ${r.eligible} capture file(s) older than ${retentionHours}h would be reaped\n`,
  );
}

async function runCapturesPrune(dir: string, retentionHours: number): Promise<void> {
  const r = await pruneFilesOlderThan(dir, { retentionHours, dryRun: false, label: "captures" });
  const mb = (r.bytesFreed / (1024 * 1024)).toFixed(1);
  console.log(`  captures: reaped ${r.removed} capture file(s) (${mb} MB)\n`);
}

async function runTempfilesPrune(
  dirs: ReturnType<typeof resolveDirectories>,
  retentionHours: number,
  dryRun: boolean,
): Promise<void> {
  const r = await pruneEditorLeftovers(dirs, { retentionHours, dryRun });
  const verb = dryRun ? "would delete" : "deleted";
  const count = dryRun ? r.eligible.length : r.removed;
  const recent = r.tooRecent > 0 ? `; ${r.tooRecent} newer one(s) left for now` : "";
  console.log(
    `  tempfiles: ${verb} ${count} editor backup file(s) older than ${retentionHours}h${recent}`,
  );
  for (const leftover of r.eligible) console.log(`    ${leftover.path}`);
  console.log("");
}

async function runSelfNotesSweep(retentionDays: number, dryRun: boolean): Promise<void> {
  const db = createCliDb();
  try {
    const r = await sweepSelfNotes(db, {
      retentionDays,
      staleAfterHours: HOUSEKEEPING_DEFAULTS.SELF_NOTES_STALE_HOURS,
      dryRun,
    });
    const verb = dryRun ? "would delete" : "deleted";
    const stale = r.stale > 0 ? `, ${r.stale} unread note(s) going stale` : "";
    console.log(
      `  self_notes: ${verb} ${r.removed} consumed note(s) older than ${retentionDays}d; ` +
        `last 24h: ${r.lastDay.written} written, ${r.lastDay.consumed} read, ` +
        `${r.lastDay.pending} waiting${stale}\n`,
    );
  } finally {
    await db.destroy();
  }
}

// ── Backup target (M52) ──────────────────────────────────────────

/**
 * Run the full backup. A failure is reported and fails the run (exit 1), but
 * doesn't stop the other targets: a broken backup shouldn't also cost the
 * night's memory tidy.
 */
async function runComponents(): Promise<void> {
  try {
    console.log(`  ${await runComponentsTarget()}\n`);
  } catch (err) {
    console.error(`  components FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

async function runBackup(): Promise<void> {
  try {
    const summary = await runBackupTarget(
      config.backup,
      buildMirrorDeps(config.db),
      userInfo().username,
    );
    console.log(`  ${summary}\n`);
  } catch (err) {
    console.error(`  backup FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

function previewBackup(): void {
  try {
    console.log(`  ${describeBackupTarget(config.backup, userInfo().username)}\n`);
  } catch (err) {
    console.error(`  backup: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

// ── Command ──────────────────────────────────────────────────────

export function registerHousekeepingCommands(program: Command): void {
  program
    .command("housekeeping")
    .description(
      "Tidy accreted memory (bios, core.md, long-term decant) and prune scheduled-work debris",
    )
    .option(
      "--target <name>",
      "restrict to a domain: bios | core | long_term | conversations | programs | shell_output | captures | self_notes | tempfiles | backup | components (repeatable)",
      collect,
      [],
    )
    .option("--contact <slug>", "restrict the bio tidy to a contact slug (repeatable)", collect, [])
    .option("--address-book <dir>", "override the address-book directory (bio tidy on a copy)")
    .option("--memory-dir <dir>", "override the memory directory (core tidy on a copy)")
    .option("--long-term-dir <dir>", "override the long-term directory (rollup on a copy)")
    .option("--model <alias>", "override the model alias for this run")
    .option("--force", "bypass the enabled flag and the eligibility gates")
    .option(
      "--retry-set-aside",
      "long_term: put dailies set aside after repeated failures back in the queue",
    )
    .option(
      "--refile-section <heading>",
      "core: move this section's bullets into ## Unfiled first, to be re-filed",
    )
    .option("--dry-run", "preview eligibility without an LLM call or any write")
    .action(async (opts: HousekeepingOptions) => {
      const dirs = resolveDirectories();
      const toml = loadTomlConfig(`${dirs.sycamore}/sycamore.toml`);

      const configured = toml.housekeeping.targets ?? [...HOUSEKEEPING_DEFAULTS.TARGETS];
      const selected = opts.target.length > 0 ? opts.target : configured;
      const unknown = selected.filter((t) => !KNOWN_TARGETS.includes(t));
      if (unknown.length > 0) {
        console.error(
          `Unknown target(s): ${unknown.join(", ")} (known: ${KNOWN_TARGETS.join(", ")})`,
        );
        process.exitCode = 1;
        return;
      }
      const runBios = selected.includes("bios");
      const runCore = selected.includes("core");
      const runLongTerm = selected.includes("long_term");
      const runConversations = selected.includes("conversations");
      const runPrograms = selected.includes("programs");
      const runShellOutput = selected.includes("shell_output");
      const runCaptures = selected.includes("captures");
      const runSelfNotes = selected.includes("self_notes");
      const runTempfiles = selected.includes("tempfiles");
      const runBackupTargetSelected = selected.includes(BACKUP_DEFAULTS.HOUSEKEEPING_TARGET);
      const runComponentsTargetSelected = selected.includes(
        COMPONENTS_DEFAULTS.HOUSEKEEPING_TARGET,
      );
      // The bio/core/long_term tidies are LLM calls; conversations/programs/
      // shell_output are deterministic prune sweeps — the split governs provider
      // init + banner.
      const runLlm = runBios || runCore || runLongTerm;
      if (opts.refileSection && !runCore) {
        console.error("--refile-section needs the core target (--target core).");
        process.exitCode = 1;
        return;
      }
      if (runCore && toml.housekeeping.core_min_growth_tokens !== undefined) {
        console.warn(
          "Note: [housekeeping] core_min_growth_tokens is no longer used; core now runs\n" +
            "whenever it has unfiled facts or is over [memory.core] max_tokens. Remove it.\n",
        );
      }
      const runAnySweep =
        runConversations ||
        runPrograms ||
        runShellOutput ||
        runCaptures ||
        runSelfNotes ||
        runTempfiles ||
        runBackupTargetSelected ||
        runComponentsTargetSelected;
      if (!runLlm && !runAnySweep) {
        console.log("No housekeeping targets selected.");
        return;
      }

      const minDreamSections =
        toml.housekeeping.min_dream_sections ?? HOUSEKEEPING_DEFAULTS.MIN_DREAM_SECTIONS;
      const ephemeralRetentionDays =
        toml.housekeeping.ephemeral_conversation_retention_days ??
        HOUSEKEEPING_DEFAULTS.EPHEMERAL_CONVERSATION_RETENTION_DAYS;
      const monologueRetentionDays =
        toml.housekeeping.monologue_retention_days ??
        HOUSEKEEPING_DEFAULTS.MONOLOGUE_RETENTION_DAYS;
      const programRetentionDays =
        toml.housekeeping.terminal_program_retention_days ??
        HOUSEKEEPING_DEFAULTS.TERMINAL_PROGRAM_RETENTION_DAYS;
      const shellOutputRetentionHours =
        toml.housekeeping.shell_output_retention_hours ??
        HOUSEKEEPING_DEFAULTS.SHELL_OUTPUT_RETENTION_HOURS;
      const shellOutputDir = join(dirs.data, SHELL_OUTPUT_DEFAULTS.SUBDIR);
      const captureRetentionHours =
        toml.housekeeping.capture_retention_hours ?? CAPTURE_DEFAULTS.RETENTION_HOURS;
      const capturesDir = join(dirs.data, CAPTURE_DEFAULTS.SUBDIR);
      const selfNotesRetentionDays =
        toml.housekeeping.self_notes_retention_days ??
        HOUSEKEEPING_DEFAULTS.SELF_NOTES_RETENTION_DAYS;
      const tempfilesRetentionHours =
        toml.housekeeping.tempfiles_retention_hours ??
        HOUSEKEEPING_DEFAULTS.TEMPFILES_RETENTION_HOURS;

      // Dry run: deterministic preview — no LLM, no lock, no writes.
      if (opts.dryRun) {
        console.log(`Housekeeping preview (targets: ${selected.join(", ")}):\n`);
        if (runBackupTargetSelected) previewBackup();
        if (runConversations)
          await previewConversationsPrune(ephemeralRetentionDays, monologueRetentionDays);
        if (runPrograms) await previewProgramsPrune(programRetentionDays);
        if (runShellOutput)
          await previewShellOutputPrune(shellOutputDir, shellOutputRetentionHours);
        if (runCaptures) await previewCapturesPrune(capturesDir, captureRetentionHours);
        if (runSelfNotes) await runSelfNotesSweep(selfNotesRetentionDays, true);
        if (runTempfiles) await runTempfilesPrune(dirs, tempfilesRetentionHours, true);
        if (runComponentsTargetSelected) {
          console.log("  components: would install approved updates to installed components\n");
        }
        if (runBios) previewBio(opts, dirs, minDreamSections);
        if (runCore) previewCore(opts, dirs, toml);
        if (runLongTerm) previewLongTerm(opts, dirs, buildLongTermConfig(toml, opts.model));
        return;
      }

      // Real run: respect the enabled flag unless forced.
      const enabled = toml.housekeeping.enabled ?? HOUSEKEEPING_DEFAULTS.ENABLED;
      if (!enabled && !opts.force) {
        console.log(
          "Housekeeping is disabled. Set [housekeeping].enabled = true in sycamore.toml,\n" +
            "or pass --force for a one-off run. (--dry-run previews without running.)",
        );
        return;
      }

      console.log(`Running housekeeping (targets: ${selected.join(", ")}):\n`);

      // The backup first: the night's copy is taken before anything below
      // rewrites or prunes, and a tidy that crashes can't stop it.
      if (runBackupTargetSelected) await runBackup();

      // Deterministic prune sweeps first: fast, no LLM, no provider init.
      if (runConversations)
        await runConversationsPrune(ephemeralRetentionDays, monologueRetentionDays);
      if (runPrograms) await runProgramsPrune(programRetentionDays);
      if (runShellOutput) await runShellOutputPrune(shellOutputDir, shellOutputRetentionHours);
      if (runCaptures) await runCapturesPrune(capturesDir, captureRetentionHours);
      if (runSelfNotes) await runSelfNotesSweep(selfNotesRetentionDays, false);
      if (runTempfiles) await runTempfilesPrune(dirs, tempfilesRetentionHours, false);
      if (runComponentsTargetSelected) await runComponents();

      // LLM tidies — only these need providers and the be-patient banner.
      if (runLlm) {
        const aliases = buildAliasMap(
          Object.keys(toml.aliases).length > 0 ? toml.aliases : undefined,
        );
        initProviders(toml.providers);

        // Each eligible file is one large LLM call (the whole file in, the whole
        // rewrite out), so a tidy can take a minute or two on a capable model —
        // and there's no incremental output while it runs. Set the expectation so
        // the wait doesn't look like a hang. (The systemd-timer path has no
        // operator watching, so this only matters for a manual run.)
        console.log("The bio tidy makes one large model call per file; core and the long-term");
        console.log("decant make several smaller ones. Each can take a few minutes with no");
        console.log("output until it finishes. Please be patient.\n");
        if (runBios) await runBioTarget(opts, dirs, toml, aliases);
        if (runCore) await runCoreTarget(opts, dirs, toml, aliases);
        if (runLongTerm) await runLongTermTarget(opts, dirs, toml, aliases);
      }
    });
}
