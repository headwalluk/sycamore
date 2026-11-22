/**
 * Memory management commands.
 *
 * Operator tools for inspecting and triggering memory operations.
 * The dream process normally runs on a schedule, but `sycamore memory dream`
 * lets the operator trigger it manually for testing or maintenance.
 *
 * `sycamore memory changes` (M56) lists the change events the dream has found
 * (things that stopped being true), `scan` finds them in existing notes, and
 * `apply` runs the change sweep now.
 */

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { Command } from "commander";
import type { Knex } from "knex";
import { MEMORY_CHANGES_DEFAULTS, VAULT_DEFAULTS } from "../../constants.js";
import { loadTomlConfig } from "../../config/toml.js";
import { resolveDirectories } from "../../directories.js";
import { acquireProcessLock } from "../../lib/process-lock.js";
import { buildAliasMap, type AliasMap } from "../../providers/aliases.js";
import { initProviders } from "../../providers/init.js";
import { runChangeSweep, scanForChanges } from "../../memory/change-sweep.js";
import {
  listMemoryChanges,
  listRecentMemoryChanges,
  MEMORY_CHANGE_SOURCE,
  recordMemoryChanges,
} from "../../memory/changes-store.js";
import {
  buildDreamSafetyDeps,
  runDream,
  type DreamConfig,
  type DreamSafetyDeps,
} from "../../memory/dream-executor.js";

const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_MODEL_ALIAS = "fast";
const DEFAULT_TEMPERATURE = 0.2;
const DEFAULT_STRATEGY = "standard-2026-04";
const DREAM_MAX_TOKENS = 4096;

type Directories = ReturnType<typeof resolveDirectories>;

/** What every memory command that talks to a model needs, loaded once. */
interface MemoryCliContext {
  dirs: Directories;
  aliases: AliasMap;
  strategyName: string;
  modelAlias: string;
  temperature: number;
  safety: DreamSafetyDeps;
}

function loadMemoryCliContext(): MemoryCliContext {
  const dirs = resolveDirectories();
  const toml = loadTomlConfig(`${dirs.sycamore}/sycamore.toml`);
  const aliases = buildAliasMap(Object.keys(toml.aliases).length > 0 ? toml.aliases : undefined);
  // Provider registry is module-level state, populated by
  // `initProviders` — without this the dream-executor's
  // `getProvider(...)` returns undefined and dream silently
  // no-ops with "provider not found". Same call the model
  // command makes; mirror it here so any CLI subcommand that
  // talks to an LLM sees configured providers.
  initProviders(toml.providers);
  return {
    dirs,
    aliases,
    strategyName: toml.memory.strategy ?? DEFAULT_STRATEGY,
    modelAlias: toml.memory.consolidation?.model_alias ?? DEFAULT_MODEL_ALIAS,
    temperature: toml.memory.consolidation?.temperature ?? DEFAULT_TEMPERATURE,
    safety: buildDreamSafetyDeps(dirs.sycamore, {
      retentionDays: toml.vault.retention_days ?? VAULT_DEFAULTS.RETENTION_DAYS,
      minKeep: toml.vault.min_keep ?? VAULT_DEFAULTS.MIN_KEEP,
    }),
  };
}

function dreamLockPath(dirs: Directories): string {
  return `${dirs.data}/dream.lock`;
}

export function registerMemoryCommands(program: Command, db: Knex): void {
  const cmd = program.command("memory").description("Memory management operations");

  cmd
    .command("dream")
    .description("Run the dream consolidation process (short-term → long-term)")
    .action(async () => {
      const ctx = loadMemoryCliContext();
      const config: DreamConfig = {
        modelAlias: ctx.modelAlias,
        temperature: ctx.temperature,
        maxTokens: DREAM_MAX_TOKENS,
      };

      console.log("Running dream consolidation...\n");

      const result = await runDream(
        {
          db,
          aliases: ctx.aliases,
          strategyName: ctx.strategyName,
          shortTermDir: `${ctx.dirs.memory}/short-term`,
          longTermDir: `${ctx.dirs.memory}/long-term`,
          coreMemoryPath: `${ctx.dirs.memory}/core.md`,
          addressBookDir: ctx.dirs.addressBook,
          lockfilePath: dreamLockPath(ctx.dirs),
          ...ctx.safety,
        },
        config,
      );

      if (result.lockHeld) {
        console.log(`  Another dream is in progress (lockfile held: ${dreamLockPath(ctx.dirs)}).`);
        console.log("  If you're certain no dream is running, remove the lockfile and retry.");
        return;
      }

      if (!result.dreamed) {
        console.log("  No short-term memory files to process.");
        return;
      }

      console.log(`  Files processed:  ${result.filesProcessed}`);
      console.log(`  Long-term:        ${result.longTermUpdated ? "updated" : "no changes"}`);
      console.log(`  Core:             ${result.coreUpdated ? "updated" : "no changes"}`);
      if (result.bioUpdates.length > 0) {
        console.log(`  Bio updates:      ${result.bioUpdates.join(", ")}`);
      }
      if (result.bioUpdatesNotFiled.length > 0) {
        console.log(`  Not filed (kept in long-term): ${result.bioUpdatesNotFiled.join(", ")}`);
      }
      if (result.headlinesRegenerated.length > 0) {
        console.log(`  Headlines:        ${result.headlinesRegenerated.join(", ")}`);
      }
      if (result.changesRecorded > 0 || result.changesApplied > 0) {
        console.log(
          `  Changes:          ${result.changesRecorded} found, ${result.changesApplied} applied`,
        );
      }
      console.log(`  Duration:         ${result.durationMs}ms`);
      console.log("");
    });

  const changes = cmd
    .command("changes")
    .description("Change events: things that stopped being true, and the memory they corrected");

  changes
    .command("list", { isDefault: true })
    .description("List change events, newest first")
    .option("--limit <n>", "how many to show", String(DEFAULT_LIST_LIMIT))
    .action(async (opts: { limit: string }) => {
      const limit = Number(opts.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        console.error(`--limit must be a positive whole number, got "${opts.limit}".`);
        process.exitCode = 1;
        return;
      }
      const rows = await listMemoryChanges(db, limit);
      if (rows.length === 0) {
        console.log("No change events recorded.");
        return;
      }
      for (const row of rows) {
        console.log(`${row.changedOn}  ${row.status.padEnd(8)} ${row.summary}`);
        console.log(`            terms: ${row.terms.join(", ")}  (from ${row.source})`);
        const edited = row.result?.edited ?? [];
        const flagged = row.result?.flagged ?? [];
        if (edited.length > 0) console.log(`            edited: ${edited.join(", ")}`);
        if (flagged.length > 0) {
          console.log(`            needs the operator: ${flagged.join(", ")}`);
        }
        if (row.result?.reason) console.log(`            ${row.result.reason}`);
      }
    });

  changes
    .command("scan <files...>")
    .description("Find change events in existing memory notes and record them as pending")
    .action(async (files: string[]) => {
      const ctx = loadMemoryCliContext();
      const notes = files.map((file) => ({
        label: basename(file),
        content: readFileSync(file, "utf-8"),
      }));
      const recentSince = new Date(
        Date.now() - MEMORY_CHANGES_DEFAULTS.RECENT_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString();
      const known = await listRecentMemoryChanges(db, recentSince);

      console.log(`Scanning ${notes.length} note(s) with ${ctx.modelAlias}...\n`);
      const found = await scanForChanges(
        { aliases: ctx.aliases, strategyName: ctx.strategyName },
        { modelAlias: ctx.modelAlias, temperature: ctx.temperature },
        notes,
        known,
      );
      const recorded = await recordMemoryChanges(db, found, MEMORY_CHANGE_SOURCE.scan);
      if (recorded.length === 0) {
        console.log("No new change events found.");
        return;
      }
      for (const change of recorded) {
        console.log(`  ${change.changedOn}  ${change.summary}`);
        console.log(`              terms: ${change.terms.join(", ")}`);
      }
      console.log(
        `\nRecorded ${recorded.length} pending event(s). ` +
          "`sycamore memory changes apply --dry-run` shows what the sweep would change.",
      );
    });

  changes
    .command("apply")
    .description("Correct memory for every pending change event now")
    .option("--dry-run", "show the edits without writing anything")
    .action(async (opts: { dryRun?: boolean }) => {
      const ctx = loadMemoryCliContext();
      const isDryRun = opts.dryRun === true;

      // A dry run writes nothing, so it doesn't need the lock.
      const release = isDryRun
        ? null
        : await acquireProcessLock(dreamLockPath(ctx.dirs), { holder: "memory-changes" });
      if (!isDryRun && !release) {
        console.error(
          `A dream or housekeeping run holds the memory lock (${dreamLockPath(ctx.dirs)}). Try again when it finishes.`,
        );
        process.exitCode = 1;
        return;
      }

      try {
        const result = await runChangeSweep(
          {
            db,
            aliases: ctx.aliases,
            strategyName: ctx.strategyName,
            memoryDir: ctx.dirs.memory,
            addressBookDir: ctx.dirs.addressBook,
            ...ctx.safety,
          },
          { modelAlias: ctx.modelAlias, temperature: ctx.temperature, dryRun: isDryRun },
        );

        if (result.changes.length === 0 && result.tooBroad.length === 0) {
          console.log("No pending change events.");
          return;
        }
        for (const change of result.changes) {
          console.log(`${change.changedOn}  ${change.summary}`);
        }
        console.log("");
        for (const file of result.files) {
          if (file.error) {
            console.log(`${file.label}: left unchanged (${file.error})`);
            continue;
          }
          if (file.edits.length === 0) {
            console.log(`${file.label}: nothing to change`);
            continue;
          }
          console.log(`${file.label}:`);
          for (const edit of file.edits) {
            console.log(`  ${edit.line}- ${edit.before}`);
            if (edit.action === "replace") console.log(`  ${edit.line}+ ${edit.text ?? ""}`);
          }
        }
        for (const [, flagged] of result.flagged) {
          console.log(`Needs the operator (never edited): ${flagged.join(", ")}`);
        }
        for (const broad of result.tooBroad) {
          console.log(`Skipped an event whose terms matched ${broad.files} files.`);
        }
        console.log("");
        if (isDryRun) {
          console.log("Dry run: nothing written.");
        } else {
          console.log(
            `Applied ${result.applied}, failed ${result.failed}. Every corrected file was snapshotted to the vault.`,
          );
        }
      } finally {
        release?.();
      }
    });
}
