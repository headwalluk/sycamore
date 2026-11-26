/**
 * Cross-process advisory lock (single-host).
 *
 * Sycamore runs as one process per agent, but a few jobs run *out* of that
 * process — the dream fires from a systemd timer (`sycamore memory dream`),
 * and the upcoming housekeeping passes fire from their own timer. Those jobs
 * rewrite the same files (`core.md`, the bios), so they must never run
 * concurrently. A POSIX `O_EXCL` lockfile is the mechanism: "create iff
 * absent" is a single atomic step at the kernel layer, so two acquirers can't
 * both win.
 *
 * This generalises the dream-executor's original try-once lockfile into a
 * shared primitive with two behaviours, selected per caller:
 *
 *   - **Try-once** (the dream): attempt the lock once; if it's held, give up
 *     immediately. The dream is the critical nightly step — if something else
 *     holds the write lock, it bails loudly rather than queueing.
 *
 *   - **Wait-then-run** (housekeeping): poll until the lock is free, then take
 *     it. Housekeeping is best-effort and runs *after* the dream, so waiting a
 *     little for a long dream to finish is correct — far better than skipping
 *     the night.
 *
 * Both share one lockfile, so they mutually exclude regardless of which
 * behaviour each chose.
 *
 * **Stale reclaim.** A crashed holder leaves its lockfile behind, which would
 * otherwise block a waiter forever. When `staleMs` is set, a waiter reclaims a
 * lock whose age exceeds the ceiling **and whose holder process is gone**. Age
 * comes from the `{ holder, pid, since }` metadata we write into the lockfile;
 * for a lockfile with no parseable metadata (one left by an older version), we
 * fall back to the file's mtime and can't check the holder. A live holder
 * keeps its lock however old it is: a slow dream or a hung provider call is
 * still writing, and taking the lock from it would let two writers run.
 *
 * Reclaiming renames the stale file aside before deleting it, then checks the
 * renamed file is the one judged stale. Two waiters reclaiming at once can't
 * then delete a fresh lock the other has just taken.
 *
 * **Interrupts.** A holder releases in a `finally`, which a Ctrl-C skips: the
 * default SIGINT action kills the process on the spot. So while any lock is
 * held, this module listens for SIGINT, SIGTERM and SIGHUP. When it's the only
 * listener (a CLI run), it releases every held lock and re-raises the signal,
 * so the process still dies as it would have. When something else listens too
 * (the daemon's graceful shutdown), it leaves the signal alone, and an `exit`
 * listener releases whatever is still held when the process finally exits.
 * `releaseOnInterrupt` lets a lock taken elsewhere (the dream's) join in.
 *
 * Single-host only: this is not a distributed lock. It assumes all contenders
 * share a filesystem, which is exactly the Sycamore "one node = one agent"
 * model.
 */

import {
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";

import { log } from "./log.js";
import { rethrowUnlessErrno, rethrowUnlessSyntaxError } from "./expected-errors.js";

/** Identifying metadata written into the lockfile. */
export interface LockMetadata {
  /** What took the lock — `"dream"`, `"housekeeping"`, … (for diagnostics). */
  holder: string;
  /** PID of the acquiring process. */
  pid: number;
  /** When the lock was taken, as a UTC ISO-8601 string. */
  since: string;
}

/** Releases a held lock. Idempotent-ish: safe to call once; logs if already gone. */
export type LockRelease = () => void;

export interface AcquireOptions {
  /** Identifies the holder in the lockfile + logs. */
  holder: string;
  /**
   * How long to wait for the lock, in milliseconds. `0` (the default) is
   * try-once — one attempt, then give up. A positive value polls until the
   * lock frees or the budget elapses. `Infinity` waits indefinitely (rely on
   * `staleMs` to break a crashed holder's lock).
   */
  waitMs?: number;
  /**
   * Reclaim a held lock once its age exceeds this many milliseconds. Omit to
   * never reclaim (the dream's posture — a stale lock is an operator-visible
   * error, not something to silently stomp).
   */
  staleMs?: number;
  /** Poll interval while waiting, in milliseconds. Default 1000. */
  pollMs?: number;
}

const DEFAULT_POLL_MS = 1000;

const INTERRUPT_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Releases for every lock this process holds right now. */
const heldReleases = new Set<LockRelease>();

function releaseAllHeld(): void {
  const releases = [...heldReleases];
  heldReleases.clear();
  for (const release of releases) release();
}

function onInterrupt(signal: NodeJS.Signals): void {
  const isOnlyListener = process.listenerCount(signal) === 1;
  if (!isOnlyListener) return; // The process has its own shutdown; the exit listener covers it.

  log.warn("process-lock: interrupted; releasing held locks before exiting", {
    signal,
    held: heldReleases.size,
  });
  releaseAllHeld();
  removeInterruptListeners();
  // No listeners left, so the signal now takes its default action.
  process.kill(process.pid, signal);
}

function onExit(): void {
  if (heldReleases.size === 0) return;
  log.warn("process-lock: exiting with locks held; releasing them", { held: heldReleases.size });
  releaseAllHeld();
}

function addInterruptListeners(): void {
  for (const signal of INTERRUPT_SIGNALS) process.on(signal, onInterrupt);
  process.on("exit", onExit);
}

function removeInterruptListeners(): void {
  for (const signal of INTERRUPT_SIGNALS) process.off(signal, onInterrupt);
  process.off("exit", onExit);
}

/**
 * Release `release` if the process is interrupted or exits while it's held.
 * Returns the release to call in the normal way; calling it also stops the
 * interrupt handling for this lock.
 */
export function releaseOnInterrupt(release: LockRelease): LockRelease {
  if (heldReleases.size === 0) addInterruptListeners();
  heldReleases.add(release);

  return () => {
    const isStillTracked = heldReleases.delete(release);
    if (heldReleases.size === 0) removeInterruptListeners();
    if (isStillTracked) release();
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read + parse the lockfile's metadata, or null if absent / unparseable. */
function readLockMetadata(path: string): LockMetadata | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    // Gone between EEXIST and read, or unreadable.
    rethrowUnlessErrno(error, "ENOENT", "EACCES");
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockMetadata>;
    if (
      typeof parsed.holder === "string" &&
      typeof parsed.pid === "number" &&
      typeof parsed.since === "string"
    ) {
      return { holder: parsed.holder, pid: parsed.pid, since: parsed.since };
    }
  } catch (error) {
    // Not JSON — e.g. the dream's empty lockfile, or a legacy pid string.
    rethrowUnlessSyntaxError(error);
  }
  return null;
}

/**
 * Age of the currently-held lock in milliseconds. Prefers the metadata's
 * `since`; falls back to the lockfile's mtime so a metadata-less lock (the
 * dream's) is still reclaimable. Returns null if the file vanished or its age
 * can't be determined.
 */
function heldLockAgeMs(path: string, meta: LockMetadata | null, now: number): number | null {
  if (meta) {
    const since = Date.parse(meta.since);
    if (!Number.isNaN(since)) return now - since;
  }
  try {
    return now - statSync(path).mtimeMs;
  } catch (error) {
    // Vanished — caller should just retry the create.
    rethrowUnlessErrno(error, "ENOENT");
    return null;
  }
}

/**
 * Whether the process that wrote `meta` is still running. Single-host, so a
 * signal-0 probe answers it: ESRCH means gone, success or EPERM (another
 * user's process) means alive. A recycled PID reads as alive, which errs
 * towards waiting, never towards two writers.
 */
function isHolderAlive(meta: LockMetadata): boolean {
  try {
    process.kill(meta.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Two metadata records describe the same acquisition. */
function isSameAcquisition(a: LockMetadata | null, b: LockMetadata | null): boolean {
  if (a === null || b === null) return a === b;
  return a.pid === b.pid && a.since === b.since && a.holder === b.holder;
}

/**
 * Remove a lock judged stale, without ever removing a fresh one. The file is
 * renamed aside atomically first; if what was renamed isn't the acquisition
 * we judged stale (another waiter reclaimed it and took a new lock in
 * between), it's linked back into place.
 */
function reclaimStaleLock(path: string, judged: LockMetadata | null): void {
  const aside = `${path}.stale-${randomUUID()}`;
  try {
    renameSync(path, aside);
  } catch (err) {
    // Already gone: another waiter reclaimed it first. Just retry the create.
    log.debug("process-lock: stale lock already gone", { path, error: err });
    return;
  }

  const renamed = readLockMetadata(aside);
  if (!isSameAcquisition(renamed, judged)) {
    try {
      linkSync(aside, path);
    } catch (err) {
      log.warn("process-lock: couldn't put back a lock taken during reclaim", {
        path,
        holder: renamed?.holder ?? "unknown",
        error: err,
      });
    }
  }
  unlinkSync(aside);
}

/** Try to create the lockfile atomically, writing our metadata. Returns false on EEXIST. */
function tryCreateLock(path: string, meta: LockMetadata): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeSync(fd, JSON.stringify(meta));
  } finally {
    closeSync(fd);
  }
  return true;
}

function makeRelease(path: string, ours: LockMetadata): LockRelease {
  return () => {
    // Defend against the reclaim case: if the lock on disk is no longer ours
    // (someone reclaimed it as stale and took it), don't delete their lock.
    // "Not ours" if EITHER field differs — an identical `since` (same-ms
    // collision) with a different pid is still not ours.
    const current = readLockMetadata(path);
    if (current && (current.since !== ours.since || current.pid !== ours.pid)) {
      log.warn("process-lock: lock is no longer ours at release time; leaving it", {
        path,
        ours: ours.holder,
        nowHeldBy: current.holder,
      });
      return;
    }
    try {
      unlinkSync(path);
    } catch (err) {
      log.warn("process-lock: lockfile already gone at release time", { path, error: err });
    }
  };
}

/**
 * Acquire the lock at `path`. Resolves to a release function on success, or
 * `null` if the lock couldn't be taken within the wait budget.
 */
export async function acquireProcessLock(
  path: string,
  options: AcquireOptions,
): Promise<LockRelease | null> {
  const waitMs = options.waitMs ?? 0;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = Date.now() + waitMs;
  // Say once per acquire, not once per poll, that an old lock's holder is alive.
  const reportedLiveHolders = new Set<string>();

  for (;;) {
    const meta: LockMetadata = {
      holder: options.holder,
      pid: process.pid,
      since: new Date().toISOString(),
    };

    if (tryCreateLock(path, meta)) {
      return releaseOnInterrupt(makeRelease(path, meta));
    }

    // Held by someone else. Consider reclaiming it if it's stale.
    if (options.staleMs !== undefined) {
      const held = readLockMetadata(path);
      const ageMs = heldLockAgeMs(path, held, Date.now());
      const isOld = ageMs !== null && ageMs > options.staleMs;
      const isHolderGone = held === null || !isHolderAlive(held);
      if (isOld && isHolderGone) {
        log.warn("process-lock: reclaiming stale lock", {
          path,
          holder: held?.holder ?? "unknown",
          pid: held?.pid,
          ageMs: Math.round(ageMs),
          staleMs: options.staleMs,
        });
        reclaimStaleLock(path, held);
        continue; // Retry the create immediately.
      }
      if (isOld && !reportedLiveHolders.has(path)) {
        reportedLiveHolders.add(path);
        log.warn(
          "process-lock: lock is older than its stale limit but its holder is running; waiting",
          {
            path,
            holder: held?.holder ?? "unknown",
            pid: held?.pid,
            ageMs: Math.round(ageMs ?? 0),
            staleMs: options.staleMs,
          },
        );
      }
    }

    const now = Date.now();
    if (now >= deadline) {
      return null; // Try-once exhausted, or the wait budget elapsed.
    }
    await sleep(Math.min(pollMs, deadline - now));
  }
}

/**
 * Whether the lock at `path` is currently held, without trying to take it.
 * For callers that should simply stay out of the way while a lock holder
 * works (the daydream timer, which doesn't daydream during a dream or a
 * housekeeping pass). A lock older than `staleMs` whose holder process has
 * gone counts as not held, and that is logged, since it means a crashed
 * holder left it behind. A live holder's lock is held however old it is.
 */
export function isProcessLockHeld(
  path: string,
  staleMs: number,
  now: number = Date.now(),
): boolean {
  if (!existsSync(path)) return false;

  const held = readLockMetadata(path);
  const ageMs = heldLockAgeMs(path, held, now);
  if (ageMs === null) return false; // Vanished between the checks.

  const isStale = ageMs > staleMs && (held === null || !isHolderAlive(held));
  if (isStale) {
    log.warn("process-lock: ignoring a stale lock", {
      path,
      holder: held?.holder ?? "unknown",
      ageMs: Math.round(ageMs),
      staleMs,
    });
    return false;
  }
  return true;
}
