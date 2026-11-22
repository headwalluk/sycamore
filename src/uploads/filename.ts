/**
 * Safe names for uploaded files (M55).
 *
 * The client's filename is only a suggestion. Only its last path segment is
 * used; control characters, path separators and characters that would break
 * the waiting-file note are dropped; leading dots are stripped so it can't
 * become a hidden file; and it's trimmed to a safe length in bytes with the
 * extension kept.
 */

import { extname } from "node:path";
import { UPLOAD_LIMITS } from "../constants.js";

/** Printable characters never kept in a saved name: separators and note-breakers. */
const UNSAFE_PRINTABLE = new Set(["/", "\\", "<", ">", ":", '"', "|", "?", "*"]);
/** Code points below this, and DEL, are C0 control characters. */
const FIRST_PRINTABLE_CODE_POINT = 0x20;
const DELETE_CODE_POINT = 0x7f;
/** C1 control characters. */
const C1_FIRST = 0x80;
const C1_LAST = 0x9f;
/**
 * Direction marks, embeddings, overrides and isolates. They can make a name
 * display as something it isn't ("‮txt.exe" reading as "exe.txt").
 */
const BIDI_CONTROLS = new Set([
  0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

function isKeptCharacter(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? 0;
  const isC0Control = codePoint < FIRST_PRINTABLE_CODE_POINT || codePoint === DELETE_CODE_POINT;
  const isC1Control = codePoint >= C1_FIRST && codePoint <= C1_LAST;
  const isUnsafe = isC0Control || isC1Control || BIDI_CONTROLS.has(codePoint);
  return !isUnsafe && !UNSAFE_PRINTABLE.has(character);
}

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8, never splitting a character. */
function truncateToBytes(text: string, maxBytes: number): string {
  let kept = "";
  let usedBytes = 0;
  for (const character of text) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (usedBytes + characterBytes > maxBytes) break;
    kept += character;
    usedBytes += characterBytes;
  }
  return kept;
}

const RUNS_OF_WHITESPACE = /\s+/g;
const LEADING_DOTS_AND_SPACES = /^[.\s]+/;
const FALLBACK_STEM = "upload";

/**
 * The extension of a filename, lower case and without the dot, or `""` when
 * it has none.
 */
export function uploadExtension(filename: string): string {
  return extname(filename).slice(1).toLowerCase();
}

/**
 * A safe base name for an uploaded file. Never empty, never hidden, never a
 * path. The extension, when there is one, is kept and lower-cased.
 */
export function cleanUploadFilename(
  raw: string,
  maxBytes: number = UPLOAD_LIMITS.FILENAME_MAX_BYTES,
): string {
  const lastSegment = raw.split(/[/\\]/).pop() ?? "";
  const cleaned = Array.from(lastSegment)
    .filter(isKeptCharacter)
    .join("")
    .replace(RUNS_OF_WHITESPACE, " ")
    .replace(LEADING_DOTS_AND_SPACES, "")
    .trim();

  const extension = uploadExtension(cleaned);
  const suffix = extension.length > 0 ? `.${extension}` : "";
  const rawStem = extension.length > 0 ? cleaned.slice(0, -suffix.length) : cleaned;
  const stemBudget = Math.max(1, maxBytes - Buffer.byteLength(suffix, "utf8"));
  const trimmedStem = truncateToBytes(rawStem, stemBudget).trim();
  const stem = trimmedStem.length > 0 ? trimmedStem : FALLBACK_STEM;

  return `${stem}${suffix}`;
}

/**
 * The name to try for the `attempt`-th collision: `Book1.xlsx`, then
 * `Book1 (2).xlsx`, `Book1 (3).xlsx` and so on.
 */
export function numberedFilename(filename: string, attempt: number): string {
  if (attempt <= 1) return filename;
  const extension = extname(filename);
  const stem = extension.length > 0 ? filename.slice(0, -extension.length) : filename;
  return `${stem} (${attempt})${extension}`;
}
