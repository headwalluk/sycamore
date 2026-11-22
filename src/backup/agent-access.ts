/**
 * What the agent's backup tools may see and do (M52): search the mirror and
 * restore single files from it, inside its workspace directories only.
 *
 * The workspace trees are the backed-up sources that hold nothing the dream or
 * housekeeping manage: in practice the helpers, the projects and
 * `[backup].extra_dirs`. Everything under the Sycamore root is out of reach:
 * the database, `sycamore.toml`, the secrets store, memory, the address book,
 * SOUL.md and SAFETY.md. LLM output must never mutate trust data (CLAUDE.md
 * trust rule 3), and memory already has the vault for per-file undo.
 *
 * The guard is lexical first (the requested path must sit inside a workspace
 * tree), then physical: the real path of the mirror file and of the live
 * target's directory must also sit inside the tree, so a symlink can't carry a
 * read or a write outside it. As always the OS is the real boundary; this
 * keeps the dangerous thing from being the easy thing.
 */

import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  utimesSync,
  chmodSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { BACKUP_DEFAULTS, PERMISSION_BITS_MASK } from "../constants.js";
import { isPathInside, type BackupSource, type ResolvedBackupConfig } from "../config/backup.js";
import { expandPath } from "../directories.js";
import { acquireProcessLock } from "../lib/process-lock.js";
import { backupFull, backupMirror, type MirrorDeps } from "./index.js";
import { readLastMirror } from "./snapshot.js";
import { getBackupStatus } from "./status.js";

/** Most search results returned in one call. */
export const SEARCH_RESULT_LIMIT = 50;
/** Random bytes in the temporary file name a restore writes before renaming. */
const TEMP_SUFFIX_BYTES = 4;
/** Names the agent's runs in lockfiles and logs. */
const AGENT_HOLDER = "backup_create";
const MILLIS_PER_MINUTE = 60 * 1000;
/** Chunk size for comparing a backed-up file with the live one. */
const COMPARE_CHUNK_BYTES = 64 * 1024;

/** A refusal the tools turn into a tool error rather than a crash. */
export class BackupAccessError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BackupAccessError";
  }
}

export type LiveState = "identical" | "different" | "missing";

export interface SearchMatch {
  /** Path relative to the home directory, e.g. `helpers/socials/socials.py`. */
  path: string;
  bytes: number;
  /** The mirror copy's modification time, UTC ISO. */
  modifiedAt: string;
  /** How the live file compares with the mirror copy. */
  live: LiveState;
}

export interface SearchResult {
  /** When the mirror last completed, or undefined if it never has. */
  mirrorCompletedAt: string | undefined;
  matches: SearchMatch[];
  /** True when more files matched than `SEARCH_RESULT_LIMIT`. */
  isTruncated: boolean;
}

export interface RestoreResult {
  /** The live file that was restored, absolute. */
  path: string;
  /** Where the overwritten live file was kept, or undefined if there was none. */
  savedCurrentTo: string | undefined;
  /** True when the live file already matched the mirror, so nothing changed. */
  wasAlreadyIdentical: boolean;
}

export interface AgentAccessOptions {
  /** The live SQLite file, never reachable even if it sits in a workspace tree. */
  sqlitePath: string | undefined;
}

/**
 * The sources the agent may search and restore from: those that neither hold
 * nor sit inside anything the dream or housekeeping manage.
 */
export function workspaceTrees(config: ResolvedBackupConfig): BackupSource[] {
  return config.sources.filter((source) => {
    const touchesManagedFiles = config.memoryLockedPaths.some(
      (managed) => isPathInside(managed, source.path) || isPathInside(source.path, managed),
    );
    return !touchesManagedFiles;
  });
}

/** The workspace tree holding `livePath`, or a refusal. */
function treeFor(
  config: ResolvedBackupConfig,
  livePath: string,
  options: AgentAccessOptions,
): BackupSource {
  const isDatabaseFile =
    options.sqlitePath !== undefined &&
    (livePath === options.sqlitePath || livePath.startsWith(`${options.sqlitePath}-`));
  if (isDatabaseFile) {
    throw new BackupAccessError("not_allowed", "The database can't be restored with this tool.");
  }
  const tree = workspaceTrees(config).find((source) => isPathInside(livePath, source.path));
  if (tree === undefined) {
    const allowed = workspaceTrees(config)
      .map((source) => `~/${source.mirrorName}`)
      .join(", ");
    throw new BackupAccessError(
      "not_allowed",
      `${livePath} is outside the directories you can restore (${allowed}). ` +
        "Sycamore's own files (memory, config, the database) are restored by the operator.",
    );
  }
  return tree;
}

/** Resolve the agent's path argument (absolute, or `~/…`) to an absolute live path. */
export function resolveLivePath(config: ResolvedBackupConfig, raw: string): string {
  const trimmed = raw.trim();
  const isHomeRelative = trimmed === "~" || trimmed.startsWith("~/");
  if (!isHomeRelative && !isAbsolute(trimmed)) {
    throw new BackupAccessError(
      "bad_path",
      `Give the file's full path (e.g. ~/helpers/tool/tool.sh), not "${raw}".`,
    );
  }
  return expandPath(trimmed, config.home);
}

function mirrorPathFor(config: ResolvedBackupConfig, livePath: string): string {
  return join(config.mirrorDir, relative(config.home, livePath));
}

/** Throw unless `path`'s real location is inside `root`'s real location. */
function assertPhysicallyInside(path: string, root: string, what: string): void {
  const realRoot = realpathSync(root);
  const realPath = realpathSync(path);
  if (!isPathInside(realPath, realRoot)) {
    throw new BackupAccessError(
      "not_allowed",
      `${what} resolves outside ${root} (through a symlink), so it can't be used.`,
    );
  }
}

/** Nearest existing ancestor of `path` (itself included). */
function nearestExistingAncestor(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

/** True when two regular files hold the same bytes, read in chunks so size doesn't matter. */
function hasSameBytes(firstPath: string, secondPath: string, size: number): boolean {
  const firstFd = openSync(firstPath, "r");
  try {
    const secondFd = openSync(secondPath, "r");
    try {
      const firstChunk = Buffer.alloc(COMPARE_CHUNK_BYTES);
      const secondChunk = Buffer.alloc(COMPARE_CHUNK_BYTES);
      let offset = 0;
      while (offset < size) {
        const firstRead = readSync(firstFd, firstChunk, 0, COMPARE_CHUNK_BYTES, offset);
        const secondRead = readSync(secondFd, secondChunk, 0, COMPARE_CHUNK_BYTES, offset);
        if (firstRead !== secondRead) return false;
        if (firstRead === 0) break;
        if (!firstChunk.subarray(0, firstRead).equals(secondChunk.subarray(0, secondRead))) {
          return false;
        }
        offset += firstRead;
      }
      return true;
    } finally {
      closeSync(secondFd);
    }
  } finally {
    closeSync(firstFd);
  }
}

/**
 * Whether the live file still matches the backed-up one, by content. Size and
 * modification time are only rsync's quick check: a file rewritten with new
 * bytes of the same length and its old time would pass it, and a restore
 * skipped on that basis would leave the wrong content in place. Different
 * sizes short-circuit; equal sizes are compared byte for byte.
 */
function compareLive(mirrorPath: string, livePath: string): LiveState {
  if (!existsSync(livePath)) return "missing";
  const mirrorInfo = statSync(mirrorPath);
  const liveInfo = statSync(livePath);
  if (mirrorInfo.size !== liveInfo.size) return "different";
  return hasSameBytes(mirrorPath, livePath, mirrorInfo.size) ? "identical" : "different";
}

/**
 * Turn a search query into a test on home-relative paths. With no wildcard the
 * query is a case-insensitive substring. `*` matches within one path segment,
 * `**` across segments, `?` one character.
 */
export function buildMatcher(query: string): (path: string) => boolean {
  const normalised = query.trim().replace(/^~\//, "");
  const hasWildcard = /[*?]/.test(normalised);
  if (!hasWildcard) {
    const needle = normalised.toLowerCase();
    return (path) => path.toLowerCase().includes(needle);
  }

  let pattern = "";
  for (let index = 0; index < normalised.length; index++) {
    const char = normalised[index];
    const isDoubleStar = char === "*" && normalised[index + 1] === "*";
    if (isDoubleStar) {
      pattern += ".*";
      index += 1;
    } else if (char === "*") {
      pattern += "[^/]*";
    } else if (char === "?") {
      pattern += "[^/]";
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // A pattern without a slash matches the file name anywhere, like a shell glob
  // in the file's own directory; with a slash it must match the whole path.
  const hasSlash = normalised.includes("/");
  const regex = hasSlash ? new RegExp(`^${pattern}$`, "i") : new RegExp(`(^|/)${pattern}$`, "i");
  return (path) => regex.test(path);
}

/** Search the mirror's workspace trees. */
export function searchMirror(
  config: ResolvedBackupConfig,
  query: string,
  options: AgentAccessOptions,
): SearchResult {
  if (query.trim().length === 0) {
    throw new BackupAccessError("bad_query", "Give part of a file name or path to search for.");
  }
  const lastMirror = readLastMirror(config);
  const matchesQuery = buildMatcher(query);
  const matches: SearchMatch[] = [];
  let isTruncated = false;

  for (const tree of workspaceTrees(config)) {
    const mirrorRoot = join(config.mirrorDir, tree.mirrorName);
    if (!existsSync(mirrorRoot)) continue;
    const entries = readdirSync(mirrorRoot, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const mirrorPath = join(entry.parentPath, entry.name);
      const homeRelative = relative(config.mirrorDir, mirrorPath).split(sep).join("/");
      if (!matchesQuery(homeRelative)) continue;
      const livePath = join(config.home, homeRelative);
      const isDatabaseFile =
        options.sqlitePath !== undefined && livePath.startsWith(options.sqlitePath);
      if (isDatabaseFile) continue;

      if (matches.length >= SEARCH_RESULT_LIMIT) {
        isTruncated = true;
        break;
      }
      const info = statSync(mirrorPath);
      matches.push({
        path: homeRelative,
        bytes: info.size,
        modifiedAt: info.mtime.toISOString(),
        live: compareLive(mirrorPath, livePath),
      });
    }
    if (isTruncated) break;
  }

  matches.sort((a, b) => a.path.localeCompare(b.path));
  return { mirrorCompletedAt: lastMirror?.completedAt, matches, isTruncated };
}

function restoreTimestamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/**
 * Restore one file from the mirror to its live path. The current live file,
 * if any, is copied to `restores/<timestamp>/<home-relative path>` first.
 * Takes the backup lock, so a restore never overlaps a mirror.
 */
export async function restoreFromMirror(
  config: ResolvedBackupConfig,
  rawPath: string,
  options: AgentAccessOptions & { now?: Date },
): Promise<RestoreResult> {
  const livePath = resolveLivePath(config, rawPath);
  const tree = treeFor(config, livePath, options);
  const mirrorPath = mirrorPathFor(config, livePath);
  const mirrorTreeRoot = join(config.mirrorDir, tree.mirrorName);

  if (!existsSync(mirrorPath)) {
    throw new BackupAccessError(
      "not_in_backup",
      `There's no copy of ${livePath} in the backup mirror. Use backup_search to find it.`,
    );
  }
  const mirrorInfo = lstatSync(mirrorPath);
  if (!mirrorInfo.isFile()) {
    throw new BackupAccessError(
      "not_a_file",
      `${livePath} is not a regular file in the mirror (it's a directory or a symlink). ` +
        "Restore one file at a time.",
    );
  }
  assertPhysicallyInside(mirrorPath, mirrorTreeRoot, "The backed-up file");

  const isLivePresent = lstatExists(livePath);
  if (isLivePresent) {
    const liveInfo = lstatSync(livePath);
    if (!liveInfo.isFile()) {
      throw new BackupAccessError(
        "not_a_file",
        `${livePath} is a directory or a symlink, so it won't be overwritten.`,
      );
    }
  }
  assertPhysicallyInside(nearestExistingAncestor(dirname(livePath)), tree.path, "The target");

  const release = await acquireProcessLock(config.lockPath, {
    holder: "backup_restore",
    staleMs: BACKUP_DEFAULTS.LOCK_STALE_MS,
  });
  if (release === null) {
    throw new BackupAccessError(
      "backup_running",
      "A backup is running right now. Try the restore again in a minute.",
    );
  }

  try {
    if (isLivePresent && compareLive(mirrorPath, livePath) === "identical") {
      return { path: livePath, savedCurrentTo: undefined, wasAlreadyIdentical: true };
    }

    let savedCurrentTo: string | undefined;
    if (isLivePresent) {
      const stamp = restoreTimestamp(options.now ?? new Date());
      savedCurrentTo = join(config.restoresDir, stamp, relative(config.home, livePath));
      mkdirSync(dirname(savedCurrentTo), { recursive: true, mode: BACKUP_DEFAULTS.DIR_MODE });
      copyFileSync(livePath, savedCurrentTo);
    }

    mkdirSync(dirname(livePath), { recursive: true });
    const tempPath = join(
      dirname(livePath),
      `.${basename(livePath)}.restore-${randomBytes(TEMP_SUFFIX_BYTES).toString("hex")}`,
    );
    copyFileSync(mirrorPath, tempPath);
    chmodSync(tempPath, mirrorInfo.mode & PERMISSION_BITS_MASK);
    utimesSync(tempPath, mirrorInfo.atime, mirrorInfo.mtime);
    renameSync(tempPath, livePath);

    return { path: livePath, savedCurrentTo, wasAlreadyIdentical: false };
  } finally {
    release();
  }
}

/** True when something (even a dangling symlink) exists at `path`. */
function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

export type AgentBackupMode = "mirror" | "full";

export interface AgentBackupResult {
  mode: AgentBackupMode;
  durationMs: number;
  /** The snapshot a full backup created. */
  snapshotName: string | undefined;
  /** Backed-up directories that didn't exist and were skipped. */
  skipped: string[];
}

/**
 * Take a backup for the agent. A full backup is refused within
 * `AGENT_FULL_BACKUP_MIN_GAP_MS` of the newest snapshot unless
 * `isRepeatRequested` says the person asked again.
 */
export async function createBackupForAgent(
  config: ResolvedBackupConfig,
  deps: MirrorDeps,
  request: {
    mode: AgentBackupMode;
    isRepeatRequested: boolean;
    agentUser: string;
    now?: Date;
  },
): Promise<AgentBackupResult> {
  const startTime = Date.now();

  if (request.mode === "mirror") {
    const mirror = await backupMirror(config, deps, AGENT_HOLDER);
    return {
      mode: "mirror",
      durationMs: Date.now() - startTime,
      snapshotName: undefined,
      skipped: mirror.skipped,
    };
  }

  const newest = getBackupStatus(config, request.agentUser, request.now).snapshots.newest;
  const isTooSoon =
    newest !== undefined && newest.ageMs < BACKUP_DEFAULTS.AGENT_FULL_BACKUP_MIN_GAP_MS;
  if (isTooSoon && !request.isRepeatRequested) {
    const minutes = Math.round(newest.ageMs / MILLIS_PER_MINUTE);
    throw new BackupAccessError(
      "recent_snapshot",
      `A snapshot was made ${minutes} minute(s) ago (${newest.name}). A mirror is usually ` +
        "enough between snapshots. Only if the person has asked again for a full backup, " +
        "call this again with even_if_recent set to true.",
    );
  }

  const full = await backupFull(
    config,
    deps,
    { agentUser: request.agentUser, isAgentMade: true, now: request.now },
    AGENT_HOLDER,
  );
  return {
    mode: "full",
    durationMs: Date.now() - startTime,
    snapshotName: full.snapshot.name,
    skipped: full.mirror.skipped,
  };
}
