/**
 * Editor leftovers: the backup (`file~`) and auto-save (`#file#`) files an
 * editor leaves next to what the operator edited. Useful for a while, then
 * clutter. One of them matters more than clutter: `sycamore.toml~` is a
 * second copy of a file full of secrets, and nothing holds it to the
 * 0600 rule the real one has to pass.
 *
 * This module only finds them. `sycamore doctor` reports them (and must not
 * reach the logger, see src/doctor/types.ts), and the `tempfiles` housekeeping
 * target deletes them (src/lib/prune-editor-leftovers.ts).
 *
 * Emacs's `.#file` lock links are left alone on purpose: a live lock looks
 * the same as a stale one, and Emacs removes its own.
 *
 * Safety: the walk never follows a symlink (to a file or a directory), so it
 * can't leave the roots it's given; it returns regular files only; and it
 * never descends into the data directory (the database and runtime state).
 */

import { lstatSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { PERMISSION_BITS_MASK } from "../constants.js";
import type { SycamoreDirectories } from "../directories.js";

/** Directories the walk never descends into. */
const SKIPPED_DIR_NAMES: readonly string[] = [".git", "node_modules", "__pycache__"];

/** The config file whose copies hold secrets. */
export const SECRET_BEARING_FILE = "sycamore.toml";

export interface EditorLeftover {
  path: string;
  /** The file it's a copy of, by name (`sycamore.toml` for `sycamore.toml~`). */
  original: string;
  /** Permission bits. */
  mode: number;
  size: number;
  mtimeMs: number;
}

/** The name of the file this is a backup or auto-save of, or null if it's neither. */
export function leftoverOriginal(name: string): string | null {
  const isBackup = name.length > 1 && name.endsWith("~");
  if (isBackup) {
    // Numbered backups: `file.~3~`.
    const numbered = /^(.+)\.~\d+~$/.exec(name);
    return numbered?.[1] ?? name.slice(0, -1);
  }
  const isAutoSave = name.length > 2 && name.startsWith("#") && name.endsWith("#");
  if (isAutoSave) return name.slice(1, -1);
  return null;
}

/**
 * The agent's own trees: the Sycamore root (SOUL.md, the TOML, safety
 * overrides, and by default memory, the address book and handlers), plus
 * helpers and any of those moved outside it. Not the data directory, and not
 * projects or the rest of the home directory.
 */
export function editorLeftoverRoots(dirs: SycamoreDirectories): string[] {
  const candidates = [dirs.sycamore, dirs.memory, dirs.addressBook, dirs.handlers, dirs.helpers];
  const roots: string[] = [];
  for (const candidate of candidates) {
    const isInsideAnother = candidates.some(
      (other) => other !== candidate && candidate.startsWith(other + sep),
    );
    if (isInsideAnother || roots.includes(candidate)) continue;
    roots.push(candidate);
  }
  return roots;
}

/** Every editor leftover under `roots`, skipping `excludedDirs` (the data directory). */
export function findEditorLeftovers(
  roots: readonly string[],
  excludedDirs: readonly string[],
): EditorLeftover[] {
  const found: EditorLeftover[] = [];
  const pending = [...roots];
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir === undefined) break;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // A root that doesn't exist (helpers on a fresh node) has nothing in it.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      // Dirent types come from lstat, so a symlink is neither a file nor a directory here.
      if (entry.isDirectory()) {
        const isSkipped = SKIPPED_DIR_NAMES.includes(entry.name) || excludedDirs.includes(path);
        if (!isSkipped) pending.push(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const original = leftoverOriginal(entry.name);
      if (original === null) continue;
      const info = lstatSync(path);
      found.push({
        path,
        original,
        mode: info.mode & PERMISSION_BITS_MASK,
        size: info.size,
        mtimeMs: info.mtimeMs,
      });
    }
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}
