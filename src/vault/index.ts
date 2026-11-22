/**
 * The vault — per-file version history for Sycamore's internal markdown.
 *
 * Sycamore's first-party subsystems (the dream, and the housekeeping passes
 * that tidy bios and memory) rewrite identity-adjacent trust data: `core.md`,
 * the long-term memory tier, and the address-book bios. Those rewrites must be
 * *reversible* — a bad LLM-driven tidy of `paul-faulkner.md` should be one
 * command away from undone. The vault is that substrate: callers take a
 * `backup()` of a file immediately before they overwrite it, and a bad result
 * is recovered per-file with `restore()`.
 *
 * Design decisions:
 *
 *   - **Per-file, not whole-tree.** "Undo last night's bad rewrite of one bio"
 *     is the natural granularity. A whole-agent tarball (M30 backup/restore) or
 *     a git commit over the tree does this clumsily; a per-file version history
 *     does it exactly. M30 stays the disaster-recovery story; the vault is the
 *     fine-grained undo.
 *
 *   - **Human-readable keys mirroring the tree.** A file's key is its path
 *     *relative to the Sycamore root* (`memory/core.md`,
 *     `address-book/paul-faulkner.md`). Versions live at
 *     `vault/<key>/<timestamp>.md` — a directory named after the file, holding
 *     one markdown file per version. This keeps keys readable and collision-free
 *     (two distinct source paths can never collapse to the same key, the way a
 *     flattened slug could), and makes `listVersions` a plain directory read.
 *
 *   - **Markdown only; trust data excluded.** The vault versions text we can
 *     safely diff and restore: the memory tiers, the address book, and the
 *     root-level `SOUL.md` / `SAFETY.md`. It refuses the database, the encrypted
 *     secrets store, the operator's TOML, and anything outside the Sycamore
 *     root. The substrate must never hold secrets.
 *
 *   - **Atomic restores.** Writing a recovered version back over the live file
 *     goes through `atomicWriteFileSync`, the same temp+rename discipline the
 *     dream uses, so a reader never sees a half-restored file. A restore also
 *     snapshots the *current* file first, so restoring is itself reversible.
 *
 * The module is a `createVault(sycamoreRoot)` factory rather than a singleton so
 * tests can point it at a temp directory. The daemon constructs one bound to the
 * resolved `directories.sycamore`.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { log } from "../lib/log.js";
import { atomicWriteFileSync } from "../lib/atomic-write.js";

// ── Domain ────────────────────────────────────────────────────────

/**
 * The directory (relative to the Sycamore root) under which versions live.
 * Files inside it are never themselves versionable — the vault does not
 * version its own history.
 */
export const VAULT_DIR_NAME = "vault";

/**
 * The markdown domain the vault is allowed to version, expressed as paths
 * relative to the Sycamore root. A target qualifies if it is one of the
 * root-level files, or sits anywhere beneath one of the directory prefixes.
 *
 * Everything else — the SQLite DB and secrets under `data/`, the operator's
 * `*.toml`, any non-`.md` file — is refused. This is the "exclude secrets, the
 * DB, and the TOML" rule from the housekeeping plan, enforced as a whitelist
 * (safer than chasing an exclusion list).
 */
const VERSIONABLE = {
  /** Whole subtrees: any `.md` at or below these relative prefixes. */
  DIR_PREFIXES: ["memory", "address-book"] as const,
  /** Individual root-level files. */
  ROOT_FILES: ["SOUL.md", "SAFETY.md"] as const,
} as const;

const MARKDOWN_EXTENSION = ".md";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ── Types ─────────────────────────────────────────────────────────

/** A single archived version of a file. */
export interface VaultVersion {
  /** The file's key — its path relative to the Sycamore root. */
  key: string;
  /** When this version was archived, as a UTC ISO-8601 string. */
  dateTime: string;
  /** Absolute path to the archived version file on disk. */
  versionPath: string;
}

/** The outcome of a `restore()` call. */
export interface VaultRestore {
  /** The version whose content is now live again. */
  restored: VaultVersion;
  /**
   * The snapshot taken of the *previous* live file before it was overwritten,
   * so the restore is itself reversible. `null` only if the live file did not
   * exist at restore time (a restore into a gap).
   */
  previousSnapshot: VaultVersion | null;
}

/** Retention policy for `prune()`. */
export interface PrunePolicy {
  /** Delete versions older than this many days … */
  retentionDays: number;
  /** … but always keep at least this many of the most recent versions. */
  minKeep: number;
}

/** The outcome of a `prune()` call. */
export interface PruneResult {
  key: string;
  deleted: VaultVersion[];
  kept: VaultVersion[];
}

/** The vault's public surface. */
export interface Vault {
  getKey(filePath: string): string;
  backup(filePath: string, dateTime?: Date | string): VaultVersion | null;
  listVersions(filePath: string): VaultVersion[];
  restore(filePath: string, dateTime: Date | string): VaultRestore;
  prune(filePath: string, policy: PrunePolicy): PruneResult;
}

// ── Timestamp encoding ────────────────────────────────────────────

/**
 * Encode an ISO-8601 instant into a filesystem-safe version filename.
 *
 * The only character in an ISO string that isn't portable across filesystems
 * is the `:` in the time. We replace just those, leaving the date's hyphens and
 * the millisecond `.` intact, so the encoding is unambiguously reversible:
 *
 *   2026-06-20T08:15:00.123Z  →  2026-06-20T08-15-00.123Z.md
 */
function encodeVersionFilename(iso: string): string {
  return iso.replace(/:/g, "-") + MARKDOWN_EXTENSION;
}

/**
 * Reverse {@link encodeVersionFilename}. Only the time portion's hyphens (the
 * three immediately after `T`) were substituted for colons, so a positional
 * regex restores them without touching the date.
 */
function decodeVersionFilename(filename: string): string | null {
  if (!filename.endsWith(MARKDOWN_EXTENSION)) return null;
  const token = filename.slice(0, -MARKDOWN_EXTENSION.length);
  return token.replace(/T(\d{2})-(\d{2})-(\d{2})/, "T$1:$2:$3");
}

/** Normalise a caller-supplied instant (Date or ISO string) to a UTC ISO string. */
function toIso(dateTime: Date | string): string {
  const date = typeof dateTime === "string" ? new Date(dateTime) : dateTime;
  const ms = date.getTime();
  if (Number.isNaN(ms)) {
    throw new Error(`vault: invalid dateTime: ${String(dateTime)}`);
  }
  return date.toISOString();
}

// ── Factory ───────────────────────────────────────────────────────

/**
 * Build a vault rooted at `sycamoreRoot` (the resolved `~/.sycamore`).
 * Versions are stored under `<sycamoreRoot>/vault/`.
 */
export function createVault(sycamoreRoot: string): Vault {
  const root = resolve(sycamoreRoot);
  const vaultRoot = join(root, VAULT_DIR_NAME);

  /**
   * A resolved, validated target. Throws (fail loud — invalid input is a bug,
   * not a runtime condition to swallow) if the file isn't a versionable
   * markdown file inside the Sycamore root.
   */
  interface Target {
    /** Path relative to the Sycamore root (the key). */
    key: string;
    /** Absolute path to the live file. */
    absPath: string;
    /** Absolute path to this file's version directory. */
    versionDir: string;
  }

  function resolveTarget(filePath: string): Target {
    // Accept absolute or relative input; relative is interpreted against the
    // Sycamore root, matching the "all paths are relative to ~/.sycamore" rule.
    const absPath = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
    const rel = relative(root, absPath);

    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`vault: refusing path outside the Sycamore root: ${filePath}`);
    }

    // Normalise to POSIX separators for a stable, human-readable key.
    const key = rel.split(sep).join("/");

    if (key.startsWith(`${VAULT_DIR_NAME}/`)) {
      throw new Error(`vault: refusing to version a file inside the vault itself: ${key}`);
    }
    if (!key.endsWith(MARKDOWN_EXTENSION)) {
      throw new Error(`vault: refusing non-markdown file: ${key}`);
    }

    const inDomain =
      VERSIONABLE.ROOT_FILES.includes(key as (typeof VERSIONABLE.ROOT_FILES)[number]) ||
      VERSIONABLE.DIR_PREFIXES.some((prefix) => key.startsWith(`${prefix}/`));
    if (!inDomain) {
      throw new Error(
        `vault: ${key} is outside the versionable domain ` +
          `(${VERSIONABLE.DIR_PREFIXES.join("/, ")}/, ${VERSIONABLE.ROOT_FILES.join(", ")})`,
      );
    }

    return { key, absPath, versionDir: join(vaultRoot, rel) };
  }

  function readVersions(target: Target): VaultVersion[] {
    if (!existsSync(target.versionDir)) return [];

    const versions: VaultVersion[] = [];
    for (const entry of readdirSync(target.versionDir)) {
      const dateTime = decodeVersionFilename(entry);
      if (dateTime === null) {
        // A stray non-version file in the version dir. Surface it rather than
        // silently ignoring — it shouldn't be there.
        log.warn("vault: ignoring unrecognised file in version dir", {
          key: target.key,
          entry,
        });
        continue;
      }
      versions.push({
        key: target.key,
        dateTime,
        versionPath: join(target.versionDir, entry),
      });
    }

    // Newest first — the order an operator listing history expects.
    versions.sort((a, b) => b.dateTime.localeCompare(a.dateTime));
    return versions;
  }

  function writeVersion(target: Target, content: string, iso: string): VaultVersion {
    mkdirSync(target.versionDir, { recursive: true });
    const versionPath = join(target.versionDir, encodeVersionFilename(iso));
    atomicWriteFileSync(versionPath, content);
    return { key: target.key, dateTime: iso, versionPath };
  }

  function getKey(filePath: string): string {
    return resolveTarget(filePath).key;
  }

  function backup(filePath: string, dateTime?: Date | string): VaultVersion | null {
    const target = resolveTarget(filePath);

    if (!existsSync(target.absPath)) {
      // Nothing to version — the caller is about to create the file for the
      // first time. Not an error; just no prior state to preserve.
      log.debug("vault: no live file to back up (first write)", { key: target.key });
      return null;
    }

    const iso = dateTime === undefined ? new Date().toISOString() : toIso(dateTime);
    const content = readFileSync(target.absPath, "utf-8");
    const version = writeVersion(target, content, iso);
    log.debug("vault: backed up", { key: target.key, dateTime: iso });
    return version;
  }

  function listVersions(filePath: string): VaultVersion[] {
    return readVersions(resolveTarget(filePath));
  }

  function restore(filePath: string, dateTime: Date | string): VaultRestore {
    const target = resolveTarget(filePath);
    const wantIso = toIso(dateTime);

    const versions = readVersions(target);
    const match = versions.find((v) => v.dateTime === wantIso);
    if (!match) {
      throw new Error(
        `vault: no version of ${target.key} at ${wantIso} ` +
          `(${versions.length} version(s) available)`,
      );
    }

    // Snapshot the current live file before overwriting it, so the restore is
    // itself reversible. Stamp the snapshot at "now", distinct from the version
    // being restored.
    const previousSnapshot = backup(target.absPath);

    const content = readFileSync(match.versionPath, "utf-8");
    atomicWriteFileSync(target.absPath, content);
    log.info("vault: restored", {
      key: target.key,
      dateTime: match.dateTime,
      snapshotted: previousSnapshot?.dateTime ?? null,
    });

    return { restored: match, previousSnapshot };
  }

  function prune(filePath: string, policy: PrunePolicy): PruneResult {
    const target = resolveTarget(filePath);
    if (policy.retentionDays < 0 || policy.minKeep < 0) {
      throw new Error(
        `vault: prune policy must be non-negative ` +
          `(retentionDays=${policy.retentionDays}, minKeep=${policy.minKeep})`,
      );
    }

    const versions = readVersions(target); // newest first
    const cutoffMs = Date.now() - policy.retentionDays * MS_PER_DAY;

    const kept: VaultVersion[] = [];
    const deleted: VaultVersion[] = [];
    versions.forEach((version, index) => {
      const withinMinKeep = index < policy.minKeep;
      const withinRetention = new Date(version.dateTime).getTime() >= cutoffMs;
      if (withinMinKeep || withinRetention) {
        kept.push(version);
      } else {
        deleted.push(version);
      }
    });

    for (const version of deleted) {
      unlinkSync(version.versionPath);
    }
    if (deleted.length > 0) {
      log.info("vault: pruned versions", {
        key: target.key,
        deleted: deleted.length,
        kept: kept.length,
      });
    }

    return { key: target.key, deleted, kept };
  }

  return { getKey, backup, listVersions, restore, prune };
}
