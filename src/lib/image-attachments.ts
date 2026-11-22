/**
 * Chat-driven image-attachment detection + loading (M33.8a).
 *
 * Operators paste paths into chat ("look at ~/Pictures/logo.png and
 * tell me what you think"); this module scans the text for absolute
 * paths that end in a recognised image extension, validates them
 * against the operator-configured allowlist, loads each via the
 * shared image scaler (`src/lib/image-scale.ts`), and returns
 * canonical `ImageBlock`s ready to attach to a user turn.
 *
 * Why auto-detect rather than a `/attach` slash command (decided
 * 2026-05-12):
 * lower friction for the operator. The path-allowlist + the explicit
 * image-extension filter make accidental attachment essentially
 * impossible — the operator can disable the feature entirely by
 * setting `[gateways.chat].inbound_media_paths = []`.
 *
 * Tilde expansion happens at validation time so allowlist entries can
 * be operator-readable (`~/Pictures/`) and operator paths likewise.
 * Symlinks are NOT resolved before the prefix check — the allowlist
 * is operator-supplied and trusted, and `realpath()` would prevent
 * legitimate uses like "my Pictures dir is a symlink to /mnt/photos".
 */

import { homedir } from "node:os";
import { stat } from "node:fs/promises";
import { log } from "./log.js";
import { scaleImageForLLM } from "./image-scale.js";
import { detectMimeType, isImageMime } from "./mime.js";
import type { ImageBlock } from "../providers/types.js";

// ── Constants ─────────────────────────────────────────────────────

/**
 * Match absolute paths (starting with `/` or `~/`) that end in one of
 * the four image extensions Anthropic vision and `IMAGE_MIME_TYPES`
 * standardise on. Case-insensitive on the extension; the path
 * proper is preserved verbatim for filesystem lookup.
 *
 * The negative lookbehind `(?<![\w-])` prevents matches inside relative
 * paths like `relative/path/img.png` — without it, the leading `/`
 * would match anywhere in the string, producing `/path/img.png` as a
 * spurious match. The lookbehind requires the leading slash to be at
 * the start of input, or preceded by something that isn't a word char
 * or hyphen (whitespace, quotes, parens, commas, etc.).
 *
 * `\b` after the extension prevents matches like `.pngs` or `.jpg2`.
 *
 * Deliberately conservative: the extension filter is the cheap first
 * gate. The libmagic check in `extractImageAttachments` is the real
 * gate — a `.png` file that turns out to be a corrupt or non-image
 * payload gets rejected there.
 */
const IMAGE_PATH_REGEX = /(?<![\w-])(?:~\/|\/)(?:[^\s'"]+\/)?[^\s'"/]+\.(?:jpe?g|png|webp|gif)\b/gi;

// ── Types ─────────────────────────────────────────────────────────

export interface AttachmentExtractionOpts {
  /**
   * Allowlist of path prefixes. Each entry should end with `/` to
   * prevent prefix collisions (`~/Picturesx/` matching `~/Pictures`).
   * `["/"]` is the escape hatch for "any path the Sycamore user can
   * read"; `[]` disables auto-detection entirely.
   */
  allowlist: string[];
  /**
   * Maximum image edge in pixels. Forwarded to `scaleImageForLLM`.
   * Defaults to that helper's `DEFAULT_MAX_EDGE` (2000).
   */
  maxEdge?: number;
}

export interface RejectedPath {
  path: string;
  reason: "not_in_allowlist" | "not_found" | "not_a_file" | "not_an_image" | "scale_failed";
  detail?: string;
}

export interface AttachmentExtractionResult {
  /** Loaded ImageBlocks, in the order their paths appeared in the text. */
  images: ImageBlock[];
  /** Paths that were detected but couldn't be loaded. For operator-facing diagnostics. */
  rejected: RejectedPath[];
}

// ── Pure helpers ──────────────────────────────────────────────────

/**
 * Scan text for absolute paths matching the image-extension regex.
 * Returns matches in source-text order, deduplicated (operators
 * sometimes mention the same path twice in one message — once per
 * image).
 */
export function detectImagePathsInText(text: string): string[] {
  if (!text) return [];
  const matches = text.match(IMAGE_PATH_REGEX);
  if (!matches) return [];
  return [...new Set(matches)];
}

/**
 * Expand a leading `~/` to the current operator's home directory.
 * Other `~user` forms are not expanded — Sycamore runs single-user.
 */
function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return `${homedir()}/${path.slice(2)}`;
  return path;
}

/**
 * Decide whether a path is permitted under the operator-configured
 * allowlist. The `["/"]` shortcut bypasses the prefix check entirely;
 * `[]` rejects everything (disables the feature).
 */
export function isPathAllowed(path: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return false;
  if (allowlist.includes("/")) return true;

  const expandedPath = expandTilde(path);
  for (const entry of allowlist) {
    const expanded = expandTilde(entry);
    const normalised = expanded.endsWith("/") ? expanded : `${expanded}/`;
    if (expandedPath.startsWith(normalised)) return true;
  }
  return false;
}

// ── Async loader ──────────────────────────────────────────────────

/**
 * Detect, validate, scale, and base64-encode every absolute image path
 * in the supplied text. Returns one `ImageBlock` per successfully
 * loaded path, plus a list of paths that were rejected (allowlist
 * miss, missing file, wrong mime, scaling failure) for operator-facing
 * diagnostics.
 *
 * Never throws on a per-path failure — rejected paths land in
 * `result.rejected` with a structured `reason`. The caller decides
 * whether to surface the rejection to the operator (the gateway layer
 * does this in M33.8c).
 *
 * Throws when ImageMagick isn't installed — that's a host-config
 * problem that affects every image path, and bubbling it up is more
 * useful than reporting every detected path as "scale_failed".
 */
export async function extractImageAttachments(
  text: string,
  opts: AttachmentExtractionOpts,
): Promise<AttachmentExtractionResult> {
  const images: ImageBlock[] = [];
  const rejected: RejectedPath[] = [];

  const paths = detectImagePathsInText(text);
  if (paths.length === 0) return { images, rejected };

  for (const rawPath of paths) {
    const expanded = expandTilde(rawPath);

    if (!isPathAllowed(rawPath, opts.allowlist)) {
      rejected.push({ path: rawPath, reason: "not_in_allowlist" });
      continue;
    }

    let stats;
    try {
      stats = await stat(expanded);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      rejected.push({
        path: rawPath,
        reason: code === "ENOENT" ? "not_found" : "scale_failed",
        detail: (err as Error).message,
      });
      continue;
    }
    if (!stats.isFile()) {
      rejected.push({ path: rawPath, reason: "not_a_file" });
      continue;
    }

    const mimeResult = await detectMimeType(expanded);
    if (!mimeResult.available || !isImageMime(mimeResult.mime)) {
      rejected.push({
        path: rawPath,
        reason: "not_an_image",
        detail: mimeResult.available
          ? `detected mime: ${mimeResult.mime}`
          : `libmagic: ${mimeResult.reason}`,
      });
      continue;
    }

    try {
      const scaled = await scaleImageForLLM(expanded, {
        mediaType: mimeResult.mime,
        ...(opts.maxEdge !== undefined && { maxEdge: opts.maxEdge }),
      });
      images.push({
        type: "image",
        media_type: scaled.mediaType,
        data: scaled.buffer.toString("base64"),
      });
    } catch (err) {
      rejected.push({
        path: rawPath,
        reason: "scale_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (rejected.length > 0) {
    log.debug("image-attachments: some paths were rejected", {
      total: paths.length,
      accepted: images.length,
      rejected: rejected.length,
    });
  }

  return { images, rejected };
}
