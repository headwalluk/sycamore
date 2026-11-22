/**
 * The content hash: the identity of a component's files, the same on every
 * instance however the zip was made. Defined by sycamore-hub, which computes
 * the same hash:
 *
 *   for each regular file, relative to the component's folder:
 *       line = <x or -> " " <sha256 of contents, hex> " " <path> "\n"
 *   sort the lines by path, as bytes
 *   content_hash = "sha256:" + hex(sha256(concatenated lines))
 *
 * `x` marks a file listed in the manifest's `executables`. The install marker
 * is never part of the hash, and neither are editors' leftovers (backups, lock
 * and swap files): they're skipped when a folder is read, so they're never
 * zipped and never make a folder look modified. Pinned by the hub's
 * conformance fixtures, copied into tests/fixtures/components/conformance/.
 */

import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";

import { COMPONENTS_DEFAULTS } from "../constants.js";

export const HASH_PREFIX = "sha256:";

export interface ComponentFile {
  /** Relative to the component's folder, with `/` separators. */
  path: string;
  data: Buffer;
}

export interface HashedFile {
  path: string;
  executable: boolean;
  /** `sha256:` and 64 hex digits. */
  sha256: string;
  size: number;
}

/** Editors' leftovers, matched against a file's name. Never part of a component. */
const EDITOR_LEFTOVER_SUFFIXES = ["~", ".swp", ".swo", ".swx"];
const EDITOR_LEFTOVER_PREFIXES = [".#"];
const EDITOR_LEFTOVER_NAMES = [".DS_Store"];

/**
 * Emacs backups (`file~`), lock files (`.#file`, a symlink) and autosaves
 * (`#file#`), Vim swap files, and macOS's `.DS_Store`.
 */
export function isEditorLeftover(name: string): boolean {
  const isEmacsAutosave = name.length > 2 && name.startsWith("#") && name.endsWith("#");
  return (
    isEmacsAutosave ||
    EDITOR_LEFTOVER_NAMES.includes(name) ||
    EDITOR_LEFTOVER_SUFFIXES.some((suffix) => name.endsWith(suffix)) ||
    EDITOR_LEFTOVER_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Hashes each file and the whole set. */
export function hashFiles(
  files: ComponentFile[],
  executables: ReadonlySet<string>,
): { contentHash: string; files: HashedFile[] } {
  const hashed = files
    .map((file) => ({
      path: file.path,
      executable: executables.has(file.path),
      sha256: HASH_PREFIX + sha256Hex(file.data),
      size: file.data.length,
    }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

  const lines = hashed
    .map((file) => {
      const mark = file.executable ? "x" : "-";
      const hex = file.sha256.slice(HASH_PREFIX.length);
      return `${mark} ${hex} ${file.path}\n`;
    })
    .join("");

  return { contentHash: HASH_PREFIX + sha256Hex(lines), files: hashed };
}

/**
 * Reads every regular file under `dir`, except the install marker and editors'
 * leftovers. Refuses a symlink or any other special entry, since the hub would
 * refuse it too and an installed copy can't contain one. The leftovers it
 * skipped are added to `skipped`, when given, so a caller can say so.
 */
export async function readComponentFolder(
  dir: string,
  skipped: string[] = [],
): Promise<ComponentFile[]> {
  const files: ComponentFile[] = [];
  await walk(dir, "", files, skipped);
  return files;
}

async function walk(
  root: string,
  relative: string,
  files: ComponentFile[],
  skipped: string[],
): Promise<void> {
  const entries = await readdir(join(root, relative), { withFileTypes: true });
  for (const entry of entries) {
    const path = relative === "" ? entry.name : posix.join(relative, entry.name);
    const isMarker = relative === "" && entry.name === COMPONENTS_DEFAULTS.MARKER_FILENAME;
    if (isMarker) continue;
    if (isEditorLeftover(entry.name)) {
      skipped.push(path);
      continue;
    }

    const stats = await lstat(join(root, path));
    if (stats.isDirectory()) {
      await walk(root, path, files, skipped);
    } else if (stats.isFile()) {
      files.push({ path, data: await readFile(join(root, path)) });
    } else {
      throw new Error(`${path} is a symlink or other special file; a component can't contain one`);
    }
  }
}
