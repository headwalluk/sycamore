/**
 * Vault management commands.
 *
 * The vault (`src/vault/`) keeps per-file version history for Sycamore's
 * internal markdown — the memory tiers and the address-book bios. These
 * commands let the operator inspect that history and roll a file back, which
 * is the hand-operated counterpart to the housekeeping passes that take
 * versions automatically before they rewrite a file.
 *
 *   sycamore vault list    <file>              — list a file's versions
 *   sycamore vault diff     <file> [dateTime]  — diff the live file against a version
 *   sycamore vault restore  <file> <dateTime>  — roll the live file back to a version
 *
 * `<file>` is a path under `~/.sycamore/` — either relative to it
 * (`address-book/paul-faulkner.md`) or absolute. `<dateTime>` is the UTC ISO
 * string shown by `vault list`.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Command } from "commander";
import { resolveDirectories } from "../../directories.js";
import { createVault, type Vault } from "../../vault/index.js";

/** Shape of the error `execFileSync` throws on a non-zero exit. */
interface ExecError {
  status?: number;
  code?: string;
  stdout?: string;
  stderr?: string;
}

/** Resolve the live file's absolute path the same way the vault does. */
function livePath(sycamoreRoot: string, file: string): string {
  return isAbsolute(file) ? resolve(file) : resolve(sycamoreRoot, file);
}

/**
 * Run `vault`-related work, translating the vault's loud throws into a clean
 * CLI error + non-zero exit rather than an unhandled stack trace.
 */
function withVault(fn: (vault: Vault, sycamoreRoot: string) => void): void {
  const dirs = resolveDirectories();
  try {
    fn(createVault(dirs.sycamore), dirs.sycamore);
  } catch (err) {
    // The vault's own throws are already prefixed `vault: …`; don't double it.
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

export function registerVaultCommands(program: Command): void {
  const cmd = program.command("vault").description("Inspect and restore versioned markdown files");

  cmd
    .command("list")
    .argument("<file>", "path under ~/.sycamore/ (relative or absolute)")
    .description("List the archived versions of a file, newest first")
    .action((file: string) => {
      withVault((vault) => {
        const key = vault.getKey(file);
        const versions = vault.listVersions(file);

        if (versions.length === 0) {
          console.log(`No versions of ${key} yet.`);
          return;
        }

        console.log(`Versions of ${key} (newest first):\n`);
        for (const version of versions) {
          console.log(`  ${version.dateTime}`);
        }
        console.log(`\n${versions.length} version(s).`);
        console.log(`  Diff:    sycamore vault diff ${key} <dateTime>`);
        console.log(`  Restore: sycamore vault restore ${key} <dateTime>`);
      });
    });

  cmd
    .command("diff")
    .argument("<file>", "path under ~/.sycamore/ (relative or absolute)")
    .argument("[dateTime]", "version to compare against (default: most recent)")
    .description("Show what changed between a version and the live file")
    .action((file: string, dateTime: string | undefined) => {
      withVault((vault, sycamoreRoot) => {
        const key = vault.getKey(file);
        const versions = vault.listVersions(file);
        if (versions.length === 0) {
          console.log(`No versions of ${key} to diff against.`);
          return;
        }

        const target = dateTime ? versions.find((v) => v.dateTime === dateTime) : versions[0]; // newest
        if (!target) {
          console.error(`vault: no version of ${key} at ${dateTime}`);
          process.exitCode = 1;
          return;
        }

        const live = livePath(sycamoreRoot, file);
        if (!existsSync(live)) {
          console.log(`The live file ${key} does not exist; nothing to diff.`);
          return;
        }

        runDiff(target.dateTime, target.versionPath, live);
      });
    });

  cmd
    .command("restore")
    .argument("<file>", "path under ~/.sycamore/ (relative or absolute)")
    .argument("<dateTime>", "version to restore (UTC ISO, as shown by `vault list`)")
    .description("Roll the live file back to an archived version")
    .action((file: string, dateTime: string) => {
      withVault((vault) => {
        const result = vault.restore(file, dateTime);
        console.log(`Restored ${result.restored.key} to its ${result.restored.dateTime} version.`);
        if (result.previousSnapshot) {
          console.log(
            `  The previous content was saved as version ${result.previousSnapshot.dateTime}.`,
          );
          console.log(
            `  Undo this restore with: ` +
              `sycamore vault restore ${result.restored.key} ${result.previousSnapshot.dateTime}`,
          );
        }
      });
    });
}

/**
 * Shell out to `diff -u` to render the change. We lean on the OS tool rather
 * than reimplementing a differ — consistent with Sycamore's "the OS is the
 * toolbox" posture. `diff` exits 0 (identical), 1 (differences), or 2 (error);
 * only 2 is a real failure.
 */
function runDiff(dateTime: string, versionPath: string, liveFile: string): void {
  try {
    execFileSync(
      "diff",
      ["-u", "--label", `version ${dateTime}`, "--label", "current (live)", versionPath, liveFile],
      { encoding: "utf-8" },
    );
    console.log("No differences — the live file matches that version.");
  } catch (err) {
    const e = err as ExecError;
    if (e.status === 1 && typeof e.stdout === "string") {
      process.stdout.write(e.stdout);
      return;
    }
    if (e.code === "ENOENT") {
      console.error(
        `vault: 'diff' not found on this host. Inspect the version directly:\n  ${versionPath}`,
      );
      process.exitCode = 1;
      return;
    }
    console.error(`vault: diff failed: ${e.stderr ?? (err instanceof Error ? err.message : err)}`);
    process.exitCode = 1;
  }
}
