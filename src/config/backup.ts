/**
 * Backup configuration resolution (M52).
 *
 * Turns the raw `[backup]` TOML section plus the resolved `[directories]` into
 * the absolute paths the backup code works with, and refuses misconfigurations
 * at startup rather than at 1am:
 *
 *   - a backed-up directory outside `$HOME` (the mirror is laid out by
 *     `$HOME`-relative path, so it would have nowhere to go);
 *   - `dir` inside a backed-up directory, or a backed-up directory inside
 *     `dir` (the mirror would copy itself on every run);
 *   - `dir` set but `rsync` missing from `PATH`.
 *
 * Pure apart from the `PATH` lookup, so tests can drive it with a temp home.
 */

import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, isAbsolute, join, relative } from "node:path";

import { ATTACHMENT_LIMITS, BACKUP_DEFAULTS } from "../constants.js";
import { expandPath, type SycamoreDirectories } from "../directories.js";
import type { TomlBackupConfig } from "./toml.js";
import { rethrowUnlessErrno } from "../lib/expected-errors.js";

/** One directory the mirror copies, and where it lands inside the mirror. */
export interface BackupSource {
  /** Absolute path of the live directory. */
  path: string;
  /** Path relative to `$HOME`; also its path inside the mirror. */
  mirrorName: string;
}

export interface ResolvedBackupConfig {
  /** The agent's home directory; the mirror is laid out relative to it. */
  home: string;
  /** The backups root (`[backup].dir`), absolute. */
  dir: string;
  mirrorDir: string;
  snapshotsDir: string;
  restoresDir: string;
  lockPath: string;
  /** Directories to mirror, outermost only (nested ones are already covered). */
  sources: BackupSource[];
  /** rsync exclude patterns. */
  excludes: string[];
  snapshotMaxDays: number;
  /** The dream/housekeeping lockfile, held while memory files are mirrored. */
  memoryLockPath: string;
  /** Directories the dream and housekeeping rewrite (Sycamore root, memory, address book). */
  memoryLockedPaths: string[];
  /**
   * The attachment store (M59). Never backed up: copies live a few days, and
   * the agent can make them again.
   */
  attachmentsPath: string;
}

/** True when `child` is `parent` or sits somewhere beneath it. */
export function isPathInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  const isSamePath = rel === "";
  const isBeneath = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  return isSamePath || isBeneath;
}

/**
 * The directories to back up: the Sycamore-owned ones from `[directories]`
 * (which may have been moved out of the Sycamore root individually), the
 * agent's helpers and projects, then `extra_dirs`. Duplicates and directories
 * nested inside another source are dropped, so each file is mirrored once.
 */
function collectSourcePaths(dirs: SycamoreDirectories, extraDirs: string[]): string[] {
  const candidates = [
    dirs.sycamore,
    dirs.memory,
    dirs.data,
    dirs.handlers,
    dirs.addressBook,
    dirs.helpers,
    dirs.projects,
    ...extraDirs.map((raw) => expandPath(raw, dirs.home)),
  ];

  const unique = [...new Set(candidates)];
  return unique.filter((candidate) => {
    const isNestedInAnother = unique.some(
      (other) => other !== candidate && isPathInside(candidate, other),
    );
    return !isNestedInAnother;
  });
}

/**
 * Resolve `[backup]` into absolute paths and a source list, or `undefined` when
 * backups are off (no `dir`). Throws on any misconfiguration.
 */
export function resolveBackupConfig(
  raw: TomlBackupConfig,
  dirs: SycamoreDirectories,
): ResolvedBackupConfig | undefined {
  if (raw.dir === undefined) return undefined;

  const dir = expandPath(raw.dir, dirs.home);
  const sourcePaths = collectSourcePaths(dirs, raw.extra_dirs ?? []);

  const sources: BackupSource[] = sourcePaths.map((path) => {
    const isUnderHome = isPathInside(path, dirs.home) && path !== dirs.home;
    if (!isUnderHome) {
      throw new Error(
        `[backup] cannot back up ${path}: backed-up directories must be inside ${dirs.home}, ` +
          "because the mirror is laid out by home-relative path.",
      );
    }
    if (isPathInside(dir, path)) {
      throw new Error(
        `[backup] dir ${dir} is inside ${path}, which is itself backed up. ` +
          "The mirror would copy itself on every run. Move [backup] dir elsewhere.",
      );
    }
    if (isPathInside(path, dir)) {
      throw new Error(
        `[backup] ${path} is inside the backups dir ${dir}. Remove it from [backup] extra_dirs.`,
      );
    }
    return { path, mirrorName: relative(dirs.home, path) };
  });

  return {
    home: dirs.home,
    dir,
    mirrorDir: join(dir, BACKUP_DEFAULTS.MIRROR_SUBDIR),
    snapshotsDir: join(dir, BACKUP_DEFAULTS.SNAPSHOTS_SUBDIR),
    restoresDir: join(dir, BACKUP_DEFAULTS.RESTORES_SUBDIR),
    lockPath: join(dir, BACKUP_DEFAULTS.LOCK_FILENAME),
    sources,
    excludes: raw.excludes ?? [...BACKUP_DEFAULTS.EXCLUDES],
    snapshotMaxDays: raw.snapshot_max_days ?? BACKUP_DEFAULTS.SNAPSHOT_MAX_DAYS,
    memoryLockPath: join(dirs.data, BACKUP_DEFAULTS.MEMORY_LOCK_FILENAME),
    memoryLockedPaths: [dirs.sycamore, dirs.memory, dirs.addressBook],
    attachmentsPath: join(dirs.data, ATTACHMENT_LIMITS.SUBDIR),
  };
}

/** Absolute path of an executable found on `searchPath`, or `undefined`. */
export function findExecutable(name: string, searchPath: string): string | undefined {
  const entries = searchPath.split(delimiter).filter((entry) => entry.length > 0);
  for (const entry of entries) {
    const candidate = join(entry, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch (error) {
      // Not here (or not executable); the next PATH entry may have it.
      rethrowUnlessErrno(error, "ENOENT", "ENOTDIR", "EACCES");
      continue;
    }
  }
  return undefined;
}

/**
 * Backups are built with rsync, so a node with `[backup] dir` set must have it.
 * A node without backups never uses rsync and isn't checked.
 */
export function assertRsyncAvailable(searchPath: string): void {
  const rsyncPath = findExecutable(BACKUP_DEFAULTS.RSYNC_BINARY, searchPath);
  if (rsyncPath === undefined) {
    throw new Error(
      `[backup] dir is set but ${BACKUP_DEFAULTS.RSYNC_BINARY} was not found on PATH. ` +
        `Install ${BACKUP_DEFAULTS.RSYNC_BINARY} (e.g. apt install rsync), or remove [backup] dir.`,
    );
  }
}
