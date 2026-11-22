/**
 * First-run provisioning.
 *
 * Copies stock template files into the operator's ~/.sycamore/ directory
 * if they don't already exist. Gives new installations a working
 * SOUL.md, memory directory structure, sycamore.toml, and avatar
 * without manual setup.
 *
 * Only copies files that are missing — never overwrites operator edits.
 *
 * Deliberately depends on nothing but `node:fs` / `node:path`. The
 * function is called from both:
 *   - The daemon's startup (after config has loaded).
 *   - `sycamore init` (before any config exists, so the config module
 *     can't yet be imported safely).
 *
 * Adding a logger import here would bring `src/lib/log.ts` along with
 * it, which transitively requires `src/config/index.ts` — defeating
 * init's whole reason for being a separate entry point. Operators see
 * what got provisioned via the caller's own summary output (the
 * startup banner for the daemon, init's "next steps" block for init).
 */

import { existsSync, copyFileSync, mkdirSync, readdirSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";

interface ProvisionPaths {
  /** The templates/ directory in the project root (or installed location). */
  templatesDir: string;
  /** The assets/ directory for stock images (avatar, favicon). */
  assetsDir: string;
  /** Target: ~/.sycamore/ root. */
  sycamoreDir: string;
  /** Target: ~/.sycamore/memory/ root. */
  memoryDir: string;
}

export interface ProvisionResult {
  /** Files / directories the call wrote (full target paths). */
  written: string[];
  /** Files / directories already in place (caller skipped them). */
  skipped: string[];
}

/**
 * Copy a single file if the target doesn't exist. Creates parent
 * directories as needed. Returns whether a copy actually happened.
 */
function provisionFile(src: string, dest: string): boolean {
  if (existsSync(dest)) return false;
  if (!existsSync(src)) return false;

  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  return true;
}

/**
 * Copy all files from a source directory to a target directory if the
 * target directory is empty (or doesn't exist). Doesn't recurse.
 * Returns the number of files copied (0 if the target already had any).
 */
function provisionDir(srcDir: string, destDir: string): number {
  if (!existsSync(srcDir)) return 0;

  mkdirSync(destDir, { recursive: true });

  // Only provision if the target directory has no files yet.
  const existing = readdirSync(destDir).filter((f) => !f.startsWith("."));
  if (existing.length > 0) return 0;

  const sources = readdirSync(srcDir).filter((f) => !f.startsWith("."));
  let count = 0;
  for (const file of sources) {
    copyFileSync(join(srcDir, file), join(destDir, file));
    count++;
  }
  return count;
}

/**
 * Run first-run provisioning. Safe to call on every startup — only
 * copies files that don't exist yet. Returns a structured summary so
 * callers can report what happened in their own preferred shape.
 *
 * `sycamore.toml` is chmod'd to `0600` on first creation, matching the
 * permission gate enforced by `assertTomlPermissions` at daemon start.
 * Without this, a freshly-provisioned TOML inheriting `0644` from the
 * source template would crash the next boot.
 */
export function provision(paths: ProvisionPaths): ProvisionResult {
  const written: string[] = [];
  const skipped: string[] = [];

  function track(dest: string, didWrite: boolean): void {
    (didWrite ? written : skipped).push(dest);
  }

  // SOUL.md
  const soulDest = join(paths.sycamoreDir, "SOUL.md");
  track(soulDest, provisionFile(join(paths.templatesDir, "SOUL.md"), soulDest));

  // SAFETY.md — seeded once, then operator-owned end-to-end. Operator
  // edits persist across upgrades; per-tool specifics live in each
  // tool's own safety.md, not here.
  const safetyDest = join(paths.sycamoreDir, "SAFETY.md");
  track(safetyDest, provisionFile(join(paths.templatesDir, "SAFETY.md"), safetyDest));

  // sycamore.toml — commented-out defaults so the operator can see every
  // available config section without reading the docs. The one live line is
  // `[backup] dir`, so a new install can back itself up (M52).
  // Operator edits are never overwritten; upgrades that add new
  // config sections rely on the operator comparing their live
  // sycamore.toml against the shipped template (e.g. via `diff`).
  // Always-chmod 0600 on first creation so the daemon's perm gate
  // doesn't reject a freshly-provisioned TOML inheriting 0644 from
  // the source template.
  const tomlDest = join(paths.sycamoreDir, "sycamore.toml");
  const tomlWritten = provisionFile(join(paths.templatesDir, "sycamore-sample.toml"), tomlDest);
  if (tomlWritten) chmodSync(tomlDest, 0o600);
  track(tomlDest, tomlWritten);

  // Core memory
  const coreDest = join(paths.memoryDir, "core.md");
  track(coreDest, provisionFile(join(paths.templatesDir, "memory", "core.md"), coreDest));

  // Memory directories — count is 0 when the destination already had
  // anything, so we treat 0 as "skipped" and any positive count as
  // "written" for the summary.
  const longTermDest = join(paths.memoryDir, "long-term");
  track(
    longTermDest,
    provisionDir(join(paths.templatesDir, "memory", "long-term"), longTermDest) > 0,
  );
  const shortTermDest = join(paths.memoryDir, "short-term");
  track(
    shortTermDest,
    provisionDir(join(paths.templatesDir, "memory", "short-term"), shortTermDest) > 0,
  );

  // Stock avatar
  const avatarDest = join(paths.sycamoreDir, "avatar.png");
  track(avatarDest, provisionFile(join(paths.assetsDir, "sycamore-favicon.png"), avatarDest));

  // The systemd user units are not provision's job: `sycamore init`
  // renders them for the running install (src/systemd-units.ts).

  return { written, skipped };
}
