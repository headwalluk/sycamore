/**
 * Atomic file replacement.
 *
 * `writeFileSync(path, content)` issues one or more `write(2)` calls
 * to the existing inode. For files larger than a single filesystem
 * block, the write may be split — a concurrent reader can observe
 * a partial state where the first half is the new content and the
 * second half is the old. For Sycamore's runtime files (`core.md`,
 * bio files) that's a real concern: the daemon's request-builder
 * could read core mid-dream-write and see a malformed state.
 *
 * The standard fix is the "write to temp + rename" pattern, which
 * is atomic on POSIX: `rename(2)` swaps two paths in a single
 * inode-table operation, so any reader either sees the old file
 * or the new one — never partial.
 *
 * Implementation notes:
 *   - The temp file MUST live on the same filesystem as the target,
 *     or `rename(2)` falls back to copy + unlink and loses atomicity.
 *     We achieve that by creating the temp in the same directory.
 *   - The temp filename includes the target basename + a random
 *     suffix so concurrent writers (different processes / threads)
 *     don't collide on the temp itself.
 *   - We chmod the temp to match the original target's mode if it
 *     existed, so atomic-replacing a `0600` file doesn't accidentally
 *     loosen its perms to the umask default.
 *   - On error mid-write we attempt to clean up the temp; if cleanup
 *     itself fails (e.g. ENOENT race) we swallow that — the caller
 *     gets the original write error.
 */

import {
  chmodSync,
  closeSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { rethrowUnlessErrno } from "./expected-errors.js";

/**
 * Atomically replace `path` with `content`. Either the new content
 * is fully visible to subsequent readers, or the original (or no)
 * file is. Never a partial blend of the two.
 *
 * Preserves the existing target's mode bits when the target exists;
 * uses `mode` (default 0644) for first creation. Set `mode` explicitly
 * for files that need tighter perms regardless of prior state (e.g.
 * `sycamore.toml` would use 0600, though Sycamore enforces that gate
 * elsewhere).
 */
export function atomicWriteFileSync(
  path: string,
  content: string | Buffer,
  options: { mode?: number; encoding?: BufferEncoding } = {},
): void {
  const { mode, encoding = "utf-8" } = options;
  const dir = dirname(path);
  const tempName = `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`;
  const tempPath = join(dir, tempName);

  // Determine target perms. If the target exists, preserve its mode
  // so atomic-replacing a 0600 file stays 0600. Otherwise use the
  // caller's `mode` (or fs default).
  let targetMode = mode;
  if (targetMode === undefined) {
    try {
      targetMode = statSync(path).mode & 0o777;
    } catch (error) {
      // Target doesn't exist — first creation. Leave undefined to
      // let the system default apply, then chmod below if `mode`
      // was passed by the caller.
      rethrowUnlessErrno(error, "ENOENT");
    }
  }

  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "wx", targetMode ?? 0o644);
    const buffer = typeof content === "string" ? Buffer.from(content, encoding) : content;
    let written = 0;
    while (written < buffer.length) {
      written += writeSync(fd, buffer, written, buffer.length - written, null);
    }
    closeSync(fd);
    fd = undefined;

    // Some platforms / filesystems can drop mode bits on `openSync`
    // depending on umask. Re-apply if we know the intended mode.
    if (targetMode !== undefined) {
      chmodSync(tempPath, targetMode);
    }

    renameSync(tempPath, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
        // eslint-disable-next-line house/no-swallowed-catch -- cleanup while unwinding; the original error is rethrown below
      } catch {
        // Already closed or invalid — caller will see the original error.
      }
    }
    try {
      unlinkSync(tempPath);
      // eslint-disable-next-line house/no-swallowed-catch -- cleanup while unwinding; the original error is rethrown below
    } catch {
      // Temp didn't get created or already cleaned up.
    }
    throw err;
  }
}
