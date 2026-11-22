import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AVATAR_MIME,
  buildAgentProfile,
  loadAgentProfile,
  loadAvatar,
  parseImageHeader,
} from "../src/profile/index.js";
import { CHAT_CAPABILITIES } from "../src/socket/types.js";
import { PROFILE_LIMITS, PROJECT } from "../src/constants.js";

// ── Minimal image headers ────────────────────────────────────────
//
// The parser only reads headers, so these builders emit just enough of
// each format to exercise it: a real signature and a real dimension
// field, nothing else.

function makePng(width: number, height: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8); // IHDR data length
  header.write("IHDR", 12, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

function makeJpeg(width: number, height: number): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  // APP0 (JFIF) segment of 16 bytes, to prove the walker skips segments.
  const app0 = Buffer.alloc(18);
  app0.writeUInt16BE(0xffe0, 0);
  app0.writeUInt16BE(16, 2);
  app0.write("JFIF\0", 4, "ascii");
  // Two fill bytes before SOF0, which the spec allows.
  const fill = Buffer.from([0xff, 0xff]);
  const sof0 = Buffer.alloc(19);
  sof0.writeUInt8(0xc0, 0);
  sof0.writeUInt16BE(17, 1);
  sof0.writeUInt8(8, 3); // precision
  sof0.writeUInt16BE(height, 4);
  sof0.writeUInt16BE(width, 6);
  return Buffer.concat([soi, app0, fill, sof0]);
}

function makeWebpShell(chunkType: string): Buffer {
  const bytes = Buffer.alloc(40);
  bytes.write("RIFF", 0, "ascii");
  bytes.writeUInt32LE(32, 4);
  bytes.write("WEBP", 8, "ascii");
  bytes.write(chunkType, 12, "ascii");
  return bytes;
}

function makeWebpLossy(width: number, height: number): Buffer {
  const bytes = makeWebpShell("VP8 ");
  Buffer.from([0x9d, 0x01, 0x2a]).copy(bytes, 23);
  bytes.writeUInt16LE(width, 26);
  bytes.writeUInt16LE(height, 28);
  return bytes;
}

function makeWebpLossless(width: number, height: number): Buffer {
  const bytes = makeWebpShell("VP8L");
  bytes.writeUInt8(0x2f, 20);
  const packed = (width - 1) | ((height - 1) << 14);
  bytes.writeUInt32LE(packed >>> 0, 21);
  return bytes;
}

function makeWebpExtended(width: number, height: number): Buffer {
  const bytes = makeWebpShell("VP8X");
  bytes.writeUIntLE(width - 1, 24, 3);
  bytes.writeUIntLE(height - 1, 27, 3);
  return bytes;
}

// ── parseImageHeader ─────────────────────────────────────────────

describe("parseImageHeader", () => {
  it("reads PNG dimensions from the IHDR chunk", () => {
    expect(parseImageHeader(makePng(256, 128))).toEqual({
      mime: AVATAR_MIME.png,
      width: 256,
      height: 128,
    });
  });

  it("reads JPEG dimensions from the first frame header, skipping earlier segments", () => {
    expect(parseImageHeader(makeJpeg(300, 200))).toEqual({
      mime: AVATAR_MIME.jpeg,
      width: 300,
      height: 200,
    });
  });

  it("reads lossy, lossless and extended WebP dimensions", () => {
    expect(parseImageHeader(makeWebpLossy(256, 256))).toEqual({
      mime: AVATAR_MIME.webp,
      width: 256,
      height: 256,
    });
    expect(parseImageHeader(makeWebpLossless(512, 300))).toEqual({
      mime: AVATAR_MIME.webp,
      width: 512,
      height: 300,
    });
    expect(parseImageHeader(makeWebpExtended(1024, 1024))).toEqual({
      mime: AVATAR_MIME.webp,
      width: 1024,
      height: 1024,
    });
  });

  it("rejects SVG even when it is a perfectly valid image", () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"/>');
    expect(() => parseImageHeader(svg)).toThrow(/not a PNG, JPEG or WebP/);
  });

  it("rejects GIF, which isn't an accepted avatar format", () => {
    expect(() => parseImageHeader(Buffer.from("GIF89a\x00\x01\x00\x01"))).toThrow(
      /not a PNG, JPEG or WebP/,
    );
  });

  it("rejects a PNG signature with no IHDR after it", () => {
    const truncated = makePng(256, 256).subarray(0, 12);
    expect(() => parseImageHeader(truncated)).toThrow(/IHDR/);
  });

  it("rejects a JPEG that reaches its scan data with no frame header", () => {
    const noFrame = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]);
    expect(() => parseImageHeader(noFrame)).toThrow(/no frame header/);
  });
});

// ── loadAvatar ───────────────────────────────────────────────────

describe("loadAvatar", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "sycamore-avatar-test-"));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  function writeAvatar(name: string, bytes: Buffer): string {
    const path = join(workDir, name);
    writeFileSync(path, bytes);
    return path;
  }

  it("loads a valid square PNG and digests its exact bytes", async () => {
    const bytes = makePng(256, 256);
    const avatar = await loadAvatar(writeAvatar("avatar.png", bytes));

    expect(avatar.mime).toBe(AVATAR_MIME.png);
    expect(avatar.width).toBe(256);
    expect(avatar.height).toBe(256);
    expect(avatar.bytes.equals(bytes)).toBe(true);
    expect(avatar.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("identifies the format from the bytes, not the file extension", async () => {
    const avatar = await loadAvatar(writeAvatar("avatar.png", makeJpeg(128, 128)));
    expect(avatar.mime).toBe(AVATAR_MIME.jpeg);
  });

  it("rejects a non-square image", async () => {
    const path = writeAvatar("wide.png", makePng(256, 128));
    await expect(loadAvatar(path)).rejects.toThrow(/must be square, got 256×128/);
  });

  it("rejects images smaller or larger than the allowed edge range", async () => {
    const tooSmall = PROFILE_LIMITS.AVATAR_MIN_EDGE_PX - 1;
    const tooLarge = PROFILE_LIMITS.AVATAR_MAX_EDGE_PX + 1;
    await expect(loadAvatar(writeAvatar("small.png", makePng(tooSmall, tooSmall)))).rejects.toThrow(
      /between 64 and 1024 pixels/,
    );
    await expect(loadAvatar(writeAvatar("large.png", makePng(tooLarge, tooLarge)))).rejects.toThrow(
      /between 64 and 1024 pixels/,
    );
  });

  it("rejects a file over the size limit before parsing it", async () => {
    const padding = Buffer.alloc(PROFILE_LIMITS.AVATAR_MAX_BYTES);
    const path = writeAvatar("big.png", Buffer.concat([makePng(256, 256), padding]));
    await expect(loadAvatar(path)).rejects.toThrow(/the limit is 262144/);
  });

  it("names the configured path when the file is missing", async () => {
    const path = join(workDir, "nope.png");
    await expect(loadAvatar(path)).rejects.toThrow(
      `[profile].avatar ${path}: cannot read the file`,
    );
  });

  it("rejects a directory given as the avatar path", async () => {
    const path = join(workDir, "a-directory");
    mkdirSync(path);
    await expect(loadAvatar(path)).rejects.toThrow(/not a regular file/);
  });
});

// ── Profile assembly ─────────────────────────────────────────────

describe("buildAgentProfile", () => {
  it("leaves unset fields out and lists the base capabilities when nothing is configured", () => {
    const profile = buildAgentProfile(
      "zee",
      { displayName: undefined, tagline: undefined, accentColor: undefined },
      null,
    );

    expect(profile.avatar).toBeNull();
    expect(profile.agent).toEqual({
      name: "zee",
      sycamore_version: PROJECT.VERSION,
      capabilities: [
        CHAT_CAPABILITIES.conversations,
        CHAT_CAPABILITIES.history,
        CHAT_CAPABILITIES.park,
        CHAT_CAPABILITIES.finalize,
        CHAT_CAPABILITIES.progress,
        CHAT_CAPABILITIES.locale,
      ],
    });
    expect(Object.keys(profile.agent)).not.toContain("display_name");
  });
});

describe("loadAgentProfile", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "sycamore-profile-test-"));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("describes the avatar in the agent object and adds the avatar capability", async () => {
    const bytes = makeWebpExtended(256, 256);
    const avatarPath = join(workDir, "avatar.webp");
    writeFileSync(avatarPath, bytes);

    const profile = await loadAgentProfile("zee", {
      displayName: "Zee",
      tagline: "Headwall operations and accounts",
      accentColor: "#2E7D32",
      avatarPath,
    });

    expect(profile.agent.display_name).toBe("Zee");
    expect(profile.agent.tagline).toBe("Headwall operations and accounts");
    expect(profile.agent.accent_color).toBe("#2E7D32");
    expect(profile.agent.avatar).toEqual({
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mime: AVATAR_MIME.webp,
      width: 256,
      height: 256,
      bytes: bytes.length,
    });
    expect(profile.agent.capabilities).toContain(CHAT_CAPABILITIES.avatar);
  });

  it("fails when the configured avatar is invalid", async () => {
    const avatarPath = join(workDir, "avatar.svg");
    writeFileSync(avatarPath, '<svg xmlns="http://www.w3.org/2000/svg"/>');

    await expect(
      loadAgentProfile("zee", {
        displayName: undefined,
        tagline: undefined,
        accentColor: undefined,
        avatarPath,
      }),
    ).rejects.toThrow(/not a PNG, JPEG or WebP/);
  });
});
