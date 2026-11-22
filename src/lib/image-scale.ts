/**
 * Image scaling helper for the LLM pipeline (M33.3).
 *
 * Wraps ImageMagick's `convert` via stdin/stdout so callers can scale
 * an image (path or buffer in) to a target longest-edge size and get
 * bytes back (no temp files). The chat-attach receiver (M33.8) takes
 * an operator-supplied path and feeds the scaled buffer straight into
 * an `ImageBlock`; `file_read` does the same for images the agent
 * reads itself.
 *
 * Format is preserved across scaling — a PNG in is a PNG out, a JPEG
 * in is a JPEG out. JPEG quality is fixed at 85; PNG/WEBP/GIF accept
 * the `-quality` arg but interpret it differently (PNG → zlib
 * compression level, WEBP → its own quality, GIF → effectively
 * ignored). 2000px on the longest edge is the default; chosen as a
 * cost-vs-fidelity balance — a 2000px JPEG runs ~1500 vision tokens on
 * Anthropic vs ~3000 for a typical 4032px phone-camera shot.
 *
 * Why ImageMagick subprocess rather than Sharp / Jimp / a native node
 * image library: zero new npm dependency. Matches the pandoc / jq /
 * curl pattern already used elsewhere. Operators install once via
 * `apt install imagemagick`.
 *
 * Why stdin/stdout rather than temp files: keeps the in-process path
 * (chat-attach) clean — no temp-file housekeeping. Path-to-path callers
 * pay one extra `writeFile` after the convert (negligible).
 */

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { detectMimeType, isImageMime } from "./mime.js";

// ── Constants ─────────────────────────────────────────────────────

/**
 * Default longest-edge target in pixels. Picked to keep Anthropic
 * vision token cost bounded — a 2000px JPEG runs ~1500 tokens, vs
 * 3000+ for a typical phone-camera 4032px image.
 */
export const DEFAULT_MAX_EDGE = 2000;

/**
 * JPEG quality applied via `convert -quality`. Affects JPEG output
 * directly; for PNG it's interpreted as zlib compression level
 * (similar visual fidelity at this value); WEBP applies it as quality;
 * GIF largely ignores it. Single value across formats keeps the
 * subprocess invocation uniform.
 */
const DEFAULT_QUALITY = 85;

/**
 * Map our canonical MIME types to ImageMagick's format prefix syntax
 * (e.g. `jpeg:-` writes JPEG to stdout).
 */
const IM_FORMAT: Record<string, string> = {
  "image/jpeg": "jpeg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

// ── Types ─────────────────────────────────────────────────────────

export interface ScaleResult {
  /** Scaled image bytes, ready to base64-encode for an `ImageBlock`. */
  buffer: Buffer;
  /** MIME type of the output. Always equal to the input mime — scaling preserves format. */
  mediaType: string;
  /** Convenience: `buffer.byteLength`. */
  sizeBytes: number;
}

export interface ScaleOptions {
  /** Longest-edge target in pixels. Defaults to `DEFAULT_MAX_EDGE` (2000). */
  maxEdge?: number;
  /**
   * Explicit MIME type. Required when `input` is a `Buffer` (we don't
   * sniff buffers — callers should know what they have). Optional when
   * `input` is a path; auto-detected via `src/lib/mime.ts` if absent.
   */
  mediaType?: string;
}

// ── Public API ────────────────────────────────────────────────────

/**
 * Scale an image to fit within `maxEdge` pixels on its longest
 * dimension, preserving aspect ratio. Images already smaller than the
 * target pass through unchanged (no upscaling — enforced via
 * ImageMagick's `>` resize qualifier).
 *
 * Returns the scaled bytes plus metadata. Callers piping into a
 * canonical `ImageBlock` (chat-attach, `file_read`) base64-encode
 * `result.buffer` directly.
 *
 * Throws with an actionable message when `convert` is missing or the
 * input mime is outside the supported set.
 */
export async function scaleImageForLLM(
  input: Buffer | string,
  opts: ScaleOptions = {},
): Promise<ScaleResult> {
  const maxEdge = opts.maxEdge ?? DEFAULT_MAX_EDGE;

  // Resolve mediaType + input bytes.
  let mediaType: string;
  let inputBytes: Buffer;

  if (typeof input === "string") {
    inputBytes = await readFile(input);
    if (opts.mediaType) {
      mediaType = opts.mediaType;
    } else {
      const detected = await detectMimeType(input);
      if (!detected.available) {
        throw new Error(
          `scaleImageForLLM: could not detect MIME type for ${input} ` +
            `(${detected.reason}${detected.detail ? `: ${detected.detail}` : ""}). ` +
            `Pass opts.mediaType explicitly.`,
        );
      }
      mediaType = detected.mime;
    }
  } else {
    inputBytes = input;
    if (!opts.mediaType) {
      throw new Error("scaleImageForLLM: opts.mediaType is required when input is a Buffer.");
    }
    mediaType = opts.mediaType;
  }

  if (!isImageMime(mediaType)) {
    throw new Error(
      `scaleImageForLLM: unsupported mime type "${mediaType}". ` +
        `Supported: image/jpeg, image/png, image/webp, image/gif.`,
    );
  }

  const imFormat = IM_FORMAT[mediaType]!;
  const outputBuffer = await runConvert(inputBytes, maxEdge, imFormat);

  return {
    buffer: outputBuffer,
    mediaType,
    sizeBytes: outputBuffer.byteLength,
  };
}

// ── Internals ─────────────────────────────────────────────────────

function runConvert(inputBytes: Buffer, maxEdge: number, imFormat: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "convert",
      [
        "-", // stdin
        "-resize",
        `${maxEdge}x${maxEdge}>`,
        "-quality",
        String(DEFAULT_QUALITY),
        `${imFormat}:-`, // stdout
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    const chunks: Buffer[] = [];
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      reject(
        new Error(
          code === "ENOENT"
            ? "ImageMagick `convert` not found on PATH. Install with `apt install imagemagick` (or your distro's equivalent)."
            : `ImageMagick \`convert\` failed to spawn: ${err.message}`,
        ),
      );
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `ImageMagick \`convert\` exited with code ${code}: ${stderr.trim() || "(no stderr)"}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(chunks));
    });

    child.stdin.write(inputBytes);
    child.stdin.end();
  });
}
