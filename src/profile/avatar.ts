/**
 * Agent avatar loader (M48).
 *
 * Reads the operator's `[profile].avatar` file once at daemon startup,
 * checks it, and returns the bytes plus everything the chat-socket
 * `welcome` and `avatar_image` messages need to describe them. Any
 * problem throws, and the daemon refuses to start: a broken avatar that
 * silently disappears is harder to notice than a daemon that won't boot.
 *
 * Why parse the image headers here rather than call libmagic or
 * ImageMagick (as `src/lib/mime.ts` and `src/lib/image-scale.ts` do):
 * this runs on the startup path, and a daemon that won't start because
 * `file` or `identify` isn't installed would be a poor failure. The three
 * accepted formats carry their dimensions in the first few dozen bytes.
 *
 * Why only PNG, JPEG and WebP: clients such as sycamore-web serve the
 * image from their own web origin, where an SVG can run script. The
 * format comes from the file's first bytes, never its extension.
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { PROFILE_LIMITS } from "../constants.js";
import { expandPath } from "../directories.js";

// ── Types ────────────────────────────────────────────────────────

export const AVATAR_MIME = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
} as const;

export type AvatarMime = (typeof AVATAR_MIME)[keyof typeof AVATAR_MIME];

export interface LoadedAvatar {
  /** The file's bytes, exactly as read. The digest is over these. */
  bytes: Buffer;
  /** Lowercase hex SHA-256 of `bytes`. */
  sha256: string;
  mime: AvatarMime;
  width: number;
  height: number;
}

interface ImageHeader {
  mime: AvatarMime;
  width: number;
  height: number;
}

// ── Header parsing ───────────────────────────────────────────────

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** PNG: the IHDR chunk always comes first; width and height follow its type tag. */
const PNG_IHDR_TYPE_OFFSET = 12;
const PNG_WIDTH_OFFSET = 16;
const PNG_HEIGHT_OFFSET = 20;
const PNG_MIN_HEADER_BYTES = 24;

const JPEG_SOI = Buffer.from([0xff, 0xd8, 0xff]);
const JPEG_MARKER_PREFIX = 0xff;
/** Start-of-scan: image data follows, so a frame header must already have appeared. */
const JPEG_SOS = 0xda;
const JPEG_EOI = 0xd9;
/**
 * Start-of-frame markers carry the dimensions. C4 (DHT), C8 (JPG) and
 * CC (DAC) sit in the same range but are not frame headers.
 */
const JPEG_SOF_MARKERS: ReadonlySet<number> = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
/** Markers with no length field: TEM and the RST0–RST7 restart markers. */
function isStandaloneJpegMarker(marker: number): boolean {
  const isRestart = marker >= 0xd0 && marker <= 0xd7;
  return marker === 0x01 || isRestart;
}

const RIFF_TAG = "RIFF";
const WEBP_TAG = "WEBP";
const WEBP_CHUNK_OFFSET = 12;
const WEBP_MIN_HEADER_BYTES = 30;
/** Lossy (`VP8 `): a 3-byte start code, then 14-bit width and height. */
const WEBP_VP8_START_CODE = Buffer.from([0x9d, 0x01, 0x2a]);
const WEBP_VP8_START_CODE_OFFSET = 23;
const WEBP_VP8_WIDTH_OFFSET = 26;
const WEBP_VP8_HEIGHT_OFFSET = 28;
const WEBP_VP8_DIMENSION_MASK = 0x3fff;
/** Lossless (`VP8L`): a signature byte, then 14-bit (width − 1) and (height − 1) packed LE. */
const WEBP_VP8L_SIGNATURE = 0x2f;
const WEBP_VP8L_SIGNATURE_OFFSET = 20;
const WEBP_VP8L_BITS_OFFSET = 21;
const WEBP_VP8L_DIMENSION_BITS = 14;
const WEBP_VP8L_DIMENSION_MASK = (1 << WEBP_VP8L_DIMENSION_BITS) - 1;
/** Extended (`VP8X`): 24-bit LE (width − 1) and (height − 1). */
const WEBP_VP8X_WIDTH_OFFSET = 24;
const WEBP_VP8X_HEIGHT_OFFSET = 27;

function parsePng(bytes: Buffer): ImageHeader {
  const hasIhdr =
    bytes.length >= PNG_MIN_HEADER_BYTES &&
    bytes.toString("ascii", PNG_IHDR_TYPE_OFFSET, PNG_IHDR_TYPE_OFFSET + 4) === "IHDR";
  if (!hasIhdr) {
    throw new Error("PNG file has no IHDR header; it may be truncated or corrupt");
  }
  return {
    mime: AVATAR_MIME.png,
    width: bytes.readUInt32BE(PNG_WIDTH_OFFSET),
    height: bytes.readUInt32BE(PNG_HEIGHT_OFFSET),
  };
}

function parseJpeg(bytes: Buffer): ImageHeader {
  // Walk the marker segments after SOI until a start-of-frame header.
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== JPEG_MARKER_PREFIX) {
      throw new Error(`JPEG marker expected at byte ${offset}; the file may be corrupt`);
    }
    // Any number of 0xFF fill bytes may precede a marker.
    let markerOffset = offset + 1;
    while (markerOffset < bytes.length && bytes[markerOffset] === JPEG_MARKER_PREFIX) {
      markerOffset += 1;
    }
    const marker = bytes[markerOffset];
    const segmentOffset = markerOffset + 1;

    if (isStandaloneJpegMarker(marker)) {
      offset = segmentOffset;
      continue;
    }
    if (marker === JPEG_SOS || marker === JPEG_EOI) break;
    if (segmentOffset + 2 > bytes.length) break;

    const segmentLength = bytes.readUInt16BE(segmentOffset);
    if (JPEG_SOF_MARKERS.has(marker)) {
      // Segment: length(2) precision(1) height(2) width(2).
      if (segmentOffset + 7 > bytes.length) break;
      return {
        mime: AVATAR_MIME.jpeg,
        height: bytes.readUInt16BE(segmentOffset + 3),
        width: bytes.readUInt16BE(segmentOffset + 5),
      };
    }
    offset = segmentOffset + segmentLength;
  }
  throw new Error("JPEG file has no frame header before its image data; it may be corrupt");
}

function parseWebp(bytes: Buffer): ImageHeader {
  if (bytes.length < WEBP_MIN_HEADER_BYTES) {
    throw new Error("WebP file is too short to hold a header; it may be truncated");
  }
  const chunkType = bytes.toString("ascii", WEBP_CHUNK_OFFSET, WEBP_CHUNK_OFFSET + 4);

  if (chunkType === "VP8 ") {
    const startCode = bytes.subarray(WEBP_VP8_START_CODE_OFFSET, WEBP_VP8_START_CODE_OFFSET + 3);
    if (!startCode.equals(WEBP_VP8_START_CODE)) {
      throw new Error("WebP (lossy) frame has no start code; the file may be corrupt");
    }
    return {
      mime: AVATAR_MIME.webp,
      width: bytes.readUInt16LE(WEBP_VP8_WIDTH_OFFSET) & WEBP_VP8_DIMENSION_MASK,
      height: bytes.readUInt16LE(WEBP_VP8_HEIGHT_OFFSET) & WEBP_VP8_DIMENSION_MASK,
    };
  }

  if (chunkType === "VP8L") {
    if (bytes[WEBP_VP8L_SIGNATURE_OFFSET] !== WEBP_VP8L_SIGNATURE) {
      throw new Error("WebP (lossless) stream has no signature byte; the file may be corrupt");
    }
    const packed = bytes.readUInt32LE(WEBP_VP8L_BITS_OFFSET);
    const widthMinusOne = packed & WEBP_VP8L_DIMENSION_MASK;
    const heightMinusOne = (packed >>> WEBP_VP8L_DIMENSION_BITS) & WEBP_VP8L_DIMENSION_MASK;
    return { mime: AVATAR_MIME.webp, width: widthMinusOne + 1, height: heightMinusOne + 1 };
  }

  if (chunkType === "VP8X") {
    return {
      mime: AVATAR_MIME.webp,
      width: bytes.readUIntLE(WEBP_VP8X_WIDTH_OFFSET, 3) + 1,
      height: bytes.readUIntLE(WEBP_VP8X_HEIGHT_OFFSET, 3) + 1,
    };
  }

  throw new Error(`WebP file has an unrecognised first chunk ${JSON.stringify(chunkType)}`);
}

/**
 * Identify an image from its first bytes and read its dimensions.
 * Throws for anything that isn't PNG, JPEG or WebP. Exported for tests.
 */
export function parseImageHeader(bytes: Buffer): ImageHeader {
  const isPng = bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
  if (isPng) return parsePng(bytes);

  const isJpeg = bytes.subarray(0, JPEG_SOI.length).equals(JPEG_SOI);
  if (isJpeg) return parseJpeg(bytes);

  const isWebp =
    bytes.toString("ascii", 0, 4) === RIFF_TAG && bytes.toString("ascii", 8, 12) === WEBP_TAG;
  if (isWebp) return parseWebp(bytes);

  throw new Error("not a PNG, JPEG or WebP image (SVG and other formats are not accepted)");
}

// ── Loading ──────────────────────────────────────────────────────

/**
 * Resolve `[profile].avatar` to an absolute path. Absolute and `~/` paths
 * are taken as they are; anything else is relative to the Sycamore
 * directory, so `avatar = "avatar.png"` means `~/.sycamore/avatar.png`.
 * Shared by the config module and `sycamore doctor`, so both look for the
 * same file.
 */
export function resolveAvatarPath(
  raw: string | undefined,
  sycamoreDir: string,
  home: string = homedir(),
): string | undefined {
  if (raw === undefined) return undefined;
  const isHomeRelative = raw === "~" || raw.startsWith("~/");
  if (isHomeRelative || isAbsolute(raw)) return expandPath(raw, home);
  return resolve(sycamoreDir, raw);
}

function checkDimensions(header: ImageHeader): void {
  const { width, height } = header;
  if (width !== height) {
    throw new Error(`must be square, got ${width}×${height}`);
  }
  const minEdge = PROFILE_LIMITS.AVATAR_MIN_EDGE_PX;
  const maxEdge = PROFILE_LIMITS.AVATAR_MAX_EDGE_PX;
  if (width < minEdge || width > maxEdge) {
    throw new Error(
      `must be between ${minEdge} and ${maxEdge} pixels square, got ${width}×${height}`,
    );
  }
}

/**
 * Load and check the avatar at `path` (already absolute). Throws with a
 * message naming the file and the problem.
 */
export async function loadAvatar(path: string): Promise<LoadedAvatar> {
  const describe = (problem: string): string => `[profile].avatar ${path}: ${problem}`;

  let sizeBytes: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error("not a regular file");
    sizeBytes = info.size;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(describe(`cannot read the file (${reason})`), { cause: err });
  }

  const maxBytes = PROFILE_LIMITS.AVATAR_MAX_BYTES;
  if (sizeBytes > maxBytes) {
    throw new Error(describe(`is ${sizeBytes} bytes; the limit is ${maxBytes}`));
  }

  const bytes = await readFile(path);
  let header: ImageHeader;
  try {
    header = parseImageHeader(bytes);
    checkDimensions(header);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(describe(reason), { cause: err });
  }

  return {
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    mime: header.mime,
    width: header.width,
    height: header.height,
  };
}
