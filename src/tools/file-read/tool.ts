/**
 * file_read tool — read a file from disk as UTF-8 text, or as an image.
 *
 * Bounded read: files over the size limit are truncated with a note.
 * Image files (JPEG, PNG, WebP, GIF, detected by libmagic) come back as
 * an `ImageBlock` the model can see, scaled to the shared LLM edge
 * limit, when the conversation's current model accepts images. On a
 * text-only model they fail with VISION_REQUIRED so the agent knows it
 * hasn't seen the picture. Other binary files are detected and
 * rejected. Media modes are keyed on the detected MIME type, so a
 * future audio mode slots in beside the image one.
 * Paths are resolved relative to the user's home directory.
 * Tilde expansion (~/) is supported.
 *
 * Security boundary is the OS (filesystem permissions), not an in-app
 * allowlist. The agent can read anything the Sycamore system user can.
 */

import { readFile, stat } from "node:fs/promises";
import { log } from "../../lib/log.js";
import { resolveToolPath } from "../path-resolve.js";
import type { Tool, ToolContext, ToolResult } from "../types.js";
import { scaleImageForLLM, type ScaleResult } from "../../lib/image-scale.js";
import { detectMimeType, isImageMime, isTextLikeMime } from "../../lib/mime.js";
import { canSeeImages } from "../../providers/model-modalities.js";

// ── Constants ────────────────────────────────────────────────────

/** Default maximum file size in bytes (5 MB). */
const DEFAULT_MAX_SIZE_BYTES = 5 * 1024 * 1024;

/** Bytes to sample for the null-byte fallback when `file(1)` is unavailable. */
const BINARY_CHECK_BYTES = 8192;

/** `content` text for an image read; the pixels ride in the image block. */
const IMAGE_CONTENT_NOTE = "[Image file: returned as an image block, not text]";

// ── Types ────────────────────────────────────────────────────────

export interface FileReadInput {
  /** Path to the file. Absolute, relative (from home), or ~/prefixed. */
  path: string;
  /** Start reading from this line (1-based, inclusive). */
  start_line?: number;
  /** Stop reading at this line (1-based, inclusive). */
  end_line?: number;
  /** Override the default max size in bytes. */
  max_bytes?: number;
}

export interface FileReadOutput {
  path: string;
  content: string;
  size_bytes: number;
  total_lines: number;
  truncated: boolean;
  /** If a line range was requested, which lines are included. */
  line_range?: { start: number; end: number };
  /** Set for media reads (images): the detected MIME type of the file. */
  media_type?: string;
  /** Set for image reads: size of the scaled bytes actually sent to the model. */
  sent_bytes?: number;
}

// ── Helpers ──────────────────────────────────────────────────────

/**
 * Fallback binary detector for hosts where `file(1)` isn't installed.
 * Samples up to 8 KB for null bytes — coarse but catches the common
 * obvious-binary cases (SQLite, executables, compressed archives).
 * The mime-type gate via libmagic is preferred when available.
 */
function isBinaryByNullByteSample(buffer: Buffer): boolean {
  const checkLen = Math.min(buffer.length, BINARY_CHECK_BYTES);
  for (let i = 0; i < checkLen; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

/**
 * Extract a line range from content.
 * Lines are 1-based. Returns the selected lines joined with newlines.
 */
function extractLineRange(
  content: string,
  startLine: number,
  endLine: number,
): { text: string; actualStart: number; actualEnd: number; totalLines: number } {
  const lines = content.split("\n");
  const totalLines = lines.length;
  const start = Math.max(1, startLine);
  const end = Math.min(totalLines, endLine);
  const selected = lines.slice(start - 1, end);
  return {
    text: selected.join("\n"),
    actualStart: start,
    actualEnd: end,
    totalLines,
  };
}

/** Build a failed result with the empty content shape every error shares. */
function failure(
  path: string,
  sizeBytes: number,
  code: string,
  message: string,
): ToolResult<FileReadOutput> {
  return {
    success: false,
    content: { path, content: "", size_bytes: sizeBytes, total_lines: 0, truncated: false },
    error: { code, message },
  };
}

/**
 * Image mode. Gate on the model first (no point scaling bytes a
 * text-only model will drop), then scale with the same helper the
 * chat-attach path uses and return the metadata as a text block
 * followed by the image.
 */
async function readImage(
  resolvedPath: string,
  sizeBytes: number,
  mediaType: string,
  context: ToolContext,
): Promise<ToolResult<FileReadOutput>> {
  if (!canSeeImages(context.modelModalities)) {
    return failure(
      resolvedPath,
      sizeBytes,
      "VISION_REQUIRED",
      `File is an image (${mediaType}, ${sizeBytes} bytes), and Sycamore has the model for this ` +
        `request down as text-only, so the image wasn't sent. Don't describe its contents. ` +
        `This is about this request only, not a fact to remember: next time, try file_read ` +
        `again and go by what it returns. Tell the user; if the model should handle images, ` +
        `the operator can check Sycamore's log, or the user can switch with \`/model <alias>\`.`,
    );
  }

  let scaled: ScaleResult;
  try {
    scaled = await scaleImageForLLM(resolvedPath, { mediaType });
  } catch (err) {
    log.warn("file_read: image scaling failed", { path: resolvedPath, mediaType, error: err });
    return failure(
      resolvedPath,
      sizeBytes,
      "IMAGE_SCALE_FAILED",
      `Could not prepare the image for viewing: ${(err as Error).message}`,
    );
  }

  const output: FileReadOutput = {
    path: resolvedPath,
    content: IMAGE_CONTENT_NOTE,
    size_bytes: sizeBytes,
    total_lines: 0,
    truncated: false,
    media_type: scaled.mediaType,
    sent_bytes: scaled.sizeBytes,
  };

  log.info("file_read: returning image", {
    path: resolvedPath,
    mediaType: scaled.mediaType,
    sizeBytes,
    sentBytes: scaled.sizeBytes,
  });

  return {
    success: true,
    content: output,
    contentBlocks: [
      { type: "text", text: JSON.stringify(output) },
      { type: "image", media_type: scaled.mediaType, data: scaled.buffer.toString("base64") },
    ],
  };
}

// ── Tool ─────────────────────────────────────────────────────────

export const fileReadTool: Tool<FileReadInput, FileReadOutput> = {
  name: "file_read",
  description:
    "Read a file from disk. Text files come back as UTF-8; files over 5 MB are truncated, " +
    "and start_line/end_line read a specific range. Image files (JPEG, PNG, WebP, GIF) come " +
    "back as an image you can see, scaled to at most 2000px on the longest edge, when the " +
    "current model supports vision; on a text-only model the call fails with VISION_REQUIRED. " +
    "Paths can be absolute, relative to the home directory, or use ~/.",

  input_schema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Path to the file. Absolute (/etc/hosts), relative from home (Documents/notes.txt), or tilde-prefixed (~/projects/foo.ts).",
      },
      start_line: {
        type: "number",
        description: "First line to return (1-based, inclusive). Omit to start from the beginning.",
      },
      end_line: {
        type: "number",
        description: "Last line to return (1-based, inclusive). Omit to read to the end.",
      },
      max_bytes: {
        type: "number",
        description: `Override the default max file size (${DEFAULT_MAX_SIZE_BYTES} bytes).`,
      },
    },
    required: ["path"],
  },

  category: "system",
  capability_tags: ["reads_filesystem"],
  required_scopes: ["chat"],
  available_in: ["conversation", "task_iteration", "handler"],
  // Headroom for ImageMagick scaling a large photo in image mode.
  timeout_seconds: 15,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return {
      name: this.name,
      description: this.description,
      input_schema: this.input_schema,
    };
  },

  async handler(input: FileReadInput, context: ToolContext): Promise<ToolResult<FileReadOutput>> {
    const resolvedPath = resolveToolPath(input.path);
    const maxBytes = input.max_bytes ?? DEFAULT_MAX_SIZE_BYTES;

    // Check file exists and get size.
    let fileStats;
    try {
      fileStats = await stat(resolvedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return {
          success: false,
          content: {
            path: resolvedPath,
            content: "",
            size_bytes: 0,
            total_lines: 0,
            truncated: false,
          },
          error: { code: "NOT_FOUND", message: `File not found: ${resolvedPath}` },
        };
      }
      if (code === "EACCES") {
        return {
          success: false,
          content: {
            path: resolvedPath,
            content: "",
            size_bytes: 0,
            total_lines: 0,
            truncated: false,
          },
          error: { code: "PERMISSION_DENIED", message: `Permission denied: ${resolvedPath}` },
        };
      }
      return {
        success: false,
        content: {
          path: resolvedPath,
          content: "",
          size_bytes: 0,
          total_lines: 0,
          truncated: false,
        },
        error: { code: "READ_ERROR", message: `Cannot stat file: ${(err as Error).message}` },
      };
    }

    if (!fileStats.isFile()) {
      return {
        success: false,
        content: {
          path: resolvedPath,
          content: "",
          size_bytes: 0,
          total_lines: 0,
          truncated: false,
        },
        error: { code: "NOT_A_FILE", message: `Not a regular file: ${resolvedPath}` },
      };
    }

    const sizeBytes = fileStats.size;

    // Classify before reading. Preferred path: ask libmagic via `file
    // --mime-type`, which routes images to image mode and lets the
    // binary error name the actual format ("PDF document",
    // "application/vnd.sqlite3"). Fallback when the `file` binary is
    // missing: sample for null bytes after the read — coarser, but
    // keeps text reads working on stripped-down hosts.
    const detect = await detectMimeType(resolvedPath);
    if (detect.available && isImageMime(detect.mime)) {
      return readImage(resolvedPath, sizeBytes, detect.mime, context);
    }

    const truncated = sizeBytes > maxBytes;

    // Read the file (or the bounded portion).
    let buffer: Buffer;
    try {
      if (truncated) {
        // Read only up to maxBytes.
        const { open } = await import("node:fs/promises");
        const fh = await open(resolvedPath, "r");
        try {
          buffer = Buffer.alloc(maxBytes);
          await fh.read(buffer, 0, maxBytes, 0);
        } finally {
          await fh.close();
        }
      } else {
        buffer = await readFile(resolvedPath);
      }
    } catch (err) {
      return {
        success: false,
        content: {
          path: resolvedPath,
          content: "",
          size_bytes: sizeBytes,
          total_lines: 0,
          truncated: false,
        },
        error: { code: "READ_ERROR", message: `Failed to read file: ${(err as Error).message}` },
      };
    }

    let isBinary: boolean;
    let detectedMime: string | undefined;
    if (detect.available) {
      detectedMime = detect.mime;
      isBinary = !isTextLikeMime(detect.mime);
    } else {
      log.debug("file_read: falling back to null-byte binary detection", {
        path: resolvedPath,
        reason: detect.reason,
      });
      isBinary = isBinaryByNullByteSample(buffer);
    }

    if (isBinary) {
      const message = detectedMime
        ? `File is not readable as text: ${resolvedPath} (${detectedMime}, ${sizeBytes} bytes). ` +
          `Use a format-specific tool via shell_exec if you need its contents.`
        : `File appears to be binary (not UTF-8 text): ${resolvedPath} (${sizeBytes} bytes)`;
      return {
        success: false,
        content: {
          path: resolvedPath,
          content: "",
          size_bytes: sizeBytes,
          total_lines: 0,
          truncated: false,
        },
        error: {
          code: "BINARY_FILE",
          message,
        },
      };
    }

    let content = buffer.toString("utf-8");

    // Handle truncation note.
    if (truncated) {
      // Trim to the last complete line to avoid mid-line cuts.
      const lastNewline = content.lastIndexOf("\n");
      if (lastNewline > 0) {
        content = content.slice(0, lastNewline);
      }
      content += `\n\n[Truncated: file is ${sizeBytes} bytes, showing first ${maxBytes} bytes]`;
    }

    const totalLines = content.split("\n").length;

    // Line range extraction.
    if (input.start_line !== undefined || input.end_line !== undefined) {
      const startLine = input.start_line ?? 1;
      const endLine = input.end_line ?? totalLines;
      const range = extractLineRange(content, startLine, endLine);

      log.debug("file_read", {
        path: resolvedPath,
        lines: `${range.actualStart}-${range.actualEnd}/${range.totalLines}`,
      });

      return {
        success: true,
        content: {
          path: resolvedPath,
          content: range.text,
          size_bytes: sizeBytes,
          total_lines: range.totalLines,
          truncated,
          line_range: { start: range.actualStart, end: range.actualEnd },
        },
      };
    }

    log.debug("file_read", { path: resolvedPath, size: sizeBytes, truncated });

    return {
      success: true,
      content: {
        path: resolvedPath,
        content,
        size_bytes: sizeBytes,
        total_lines: totalLines,
        truncated,
      },
    };
  },
};
