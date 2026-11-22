/**
 * MIME-type detection + classification helpers.
 *
 * Wraps `file --mime-type --brief <path>` (libmagic) so callers can ask
 * "what is this file?" without trusting extensions. Provides three
 * classification predicates over the resulting MIME string:
 *
 *   - `isTextLikeMime(mime)` — `file_read` uses this to refuse binary
 *     bodies (PDFs, SQLite databases, executables) with a richer error
 *     than a null-byte sniff would produce.
 *   - `isImageMime(mime)` — chat-attach (M33.8), `file_read`'s image
 *     mode, and image-scaling (`src/lib/image-scale.ts`) use this to
 *     gate inputs to the four formats Anthropic vision accepts.
 *   - `detectMimeType(path)` — the underlying libmagic call.
 *
 * Originally added 2026-04-23 inside `src/tools/file-read/mime-detect.ts`
 * when `file_read` learned to distinguish binary from text. Lifted to
 * `src/lib/mime.ts` in M33.3 because chat-attach and image scaling
 * also want it — it's no longer a `file_read`-specific concern.
 *
 * Graceful fallback when `file(1)` isn't installed: the caller checks
 * `available: false` and falls back to a null-byte heuristic. This
 * keeps the tool working on minimal environments (Alpine without the
 * `file` package) at the cost of less informative errors.
 *
 * Why not call `libmagic` via a native module: the `file` binary is
 * universal-ish on Linux (preinstalled on every Debian-derived distro)
 * and free of the build-from-source burden. One process spawn per call
 * costs ~5-20 ms on a Pi — acceptable for disk-bound code paths.
 */

import { spawn } from "node:child_process";

// ── Text-like classification ──────────────────────────────────────

/**
 * MIME types we treat as text and are willing to stream into the LLM
 * context. Anything matching `text/...` or `message/...` is always
 * allowed (the `message/*` family — rfc822, news, http, sip, global —
 * is a text-shaped envelope by spec); this set captures the common
 * `application/...` types that are also human-readable.
 *
 * Conservative on purpose. Adding a mime here is a small operator-
 * safety call (will the bytes be useful to a language model?).
 */
const TEXT_LIKE_APPLICATION_MIMES: ReadonlySet<string> = new Set([
  "application/json",
  "application/javascript",
  "application/xml",
  "application/x-shellscript",
  "application/x-sh",
  "application/x-csh",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/x-toml",
  "application/x-perl",
  "application/x-python",
  "application/x-ruby",
  "application/sql",
  // Empty files report as `inode/x-empty`. There's no content to
  // misclassify as binary — let the read return an empty string.
  "inode/x-empty",
]);

/**
 * Suffix tests for the `+xml` / `+json` family per RFC 6839.
 * `application/atom+xml`, `application/ld+json`, etc.
 */
const TEXT_LIKE_SUFFIXES: readonly string[] = ["+xml", "+json", "+yaml"];

/**
 * Decide whether a mime type names a format we're willing to let
 * `file_read` stream back to the LLM.
 */
export function isTextLikeMime(mime: string): boolean {
  if (mime.startsWith("text/")) return true;
  if (mime.startsWith("message/")) return true;
  if (TEXT_LIKE_APPLICATION_MIMES.has(mime)) return true;
  for (const suffix of TEXT_LIKE_SUFFIXES) {
    if (mime.endsWith(suffix)) return true;
  }
  return false;
}

// ── Image classification ──────────────────────────────────────────

/**
 * The four image MIME types Anthropic vision and `scaleImageForLLM`
 * standardise on. Adding more (HEIC, AVIF,
 * SVG) only makes sense when a provider supports them and an operator
 * hits the gap.
 */
export const IMAGE_MIME_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
];

/**
 * Decide whether a mime type names an image format Sycamore handles
 * natively. The four members of `IMAGE_MIME_TYPES`. Used by the
 * chat-attach receiver, `scaleImageForLLM`, and `file_read`.
 */
export function isImageMime(mime: string): boolean {
  return IMAGE_MIME_TYPES.includes(mime);
}

// ── libmagic invocation ───────────────────────────────────────────

export type MimeDetectResult =
  | { available: true; mime: string }
  | { available: false; reason: "command_missing" | "command_failed"; detail?: string };

/**
 * Run `file --mime-type --brief <path>` and return the detected mime.
 *
 * Returns `{ available: false }` when the `file` binary is missing
 * or fails — callers should fall back to a cheaper heuristic rather
 * than refuse all reads. We deliberately do not throw; misconfigured
 * hosts shouldn't break callers.
 */
export function detectMimeType(path: string): Promise<MimeDetectResult> {
  return new Promise((resolve) => {
    const child = spawn("file", ["--mime-type", "--brief", path], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      resolve({
        available: false,
        reason: code === "ENOENT" ? "command_missing" : "command_failed",
        detail: err.message,
      });
    });
    child.on("close", (code) => {
      if (code !== 0) {
        resolve({
          available: false,
          reason: "command_failed",
          detail: stderr.trim() || `exit ${code}`,
        });
        return;
      }
      const mime = stdout.trim();
      if (mime.length === 0) {
        resolve({
          available: false,
          reason: "command_failed",
          detail: "empty stdout",
        });
        return;
      }
      resolve({ available: true, mime });
    });
  });
}
