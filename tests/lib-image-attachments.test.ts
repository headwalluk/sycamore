/**
 * Tests for `src/lib/image-attachments.ts` — the chat-driven image
 * auto-detect helper (M33.8a).
 *
 * Two layers:
 *   - Pure detector + allowlist logic (synchronous, no fs).
 *   - End-to-end extractor (async, integration-shaped: generates real
 *     fixtures via ImageMagick + walks them through the real scaler).
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  detectImagePathsInText,
  extractImageAttachments,
  isPathAllowed,
} from "../src/lib/image-attachments.js";
import { rethrowUnlessErrno } from "../src/lib/expected-errors.js";

const execFileAsync = promisify(execFile);

async function imageMagickAvailable(): Promise<boolean> {
  try {
    await execFileAsync("convert", ["-version"]);
    return true;
  } catch (error) {
    rethrowUnlessErrno(error, "ENOENT");
    return false;
  }
}

async function generateTestPng(path: string, width: number, height: number): Promise<void> {
  await execFileAsync("convert", ["-size", `${width}x${height}`, "xc:white", path]);
}

// ── detectImagePathsInText ────────────────────────────────────────

describe("detectImagePathsInText", () => {
  it("returns an empty array for empty / no-path input", () => {
    expect(detectImagePathsInText("")).toEqual([]);
    expect(detectImagePathsInText("just words, nothing here")).toEqual([]);
    expect(detectImagePathsInText("relative/path/img.png")).toEqual([]);
  });

  it("finds a single absolute /path/.png", () => {
    expect(detectImagePathsInText("look at /home/me/photo.png please")).toEqual([
      "/home/me/photo.png",
    ]);
  });

  it("finds a tilde-rooted path", () => {
    expect(detectImagePathsInText("compare ~/Pictures/logo.png to ours")).toEqual([
      "~/Pictures/logo.png",
    ]);
  });

  it("finds multiple paths in declaration order", () => {
    const text = "first /a/x.png then ~/b/y.jpg and /c/z.webp";
    expect(detectImagePathsInText(text)).toEqual(["/a/x.png", "~/b/y.jpg", "/c/z.webp"]);
  });

  it("dedupes paths mentioned twice", () => {
    expect(detectImagePathsInText("/a/x.png and /a/x.png again")).toEqual(["/a/x.png"]);
  });

  it("accepts every supported extension, case-insensitive", () => {
    const text = "/a/x.jpg /a/y.JPEG /a/z.png /a/w.WEBP /a/v.gif";
    expect(detectImagePathsInText(text)).toEqual([
      "/a/x.jpg",
      "/a/y.JPEG",
      "/a/z.png",
      "/a/w.WEBP",
      "/a/v.gif",
    ]);
  });

  it("does not match unsupported extensions", () => {
    expect(detectImagePathsInText("/a/file.bmp /b/file.tiff /c/file.heic")).toEqual([]);
  });

  it("stops at the file extension (no trailing punctuation captured)", () => {
    expect(detectImagePathsInText("look at /a/x.png. it's cute")).toEqual(["/a/x.png"]);
    expect(detectImagePathsInText("hey: /a/x.png, /b/y.jpg!")).toEqual(["/a/x.png", "/b/y.jpg"]);
  });

  it("does not match paths inside `.pngs`-like prefix bleed", () => {
    expect(detectImagePathsInText("/a/x.pngs is not an image")).toEqual([]);
  });
});

// ── isPathAllowed ─────────────────────────────────────────────────

describe("isPathAllowed", () => {
  const home = homedir();

  it("rejects everything when the allowlist is empty (feature disabled)", () => {
    expect(isPathAllowed("/home/me/photo.png", [])).toBe(false);
    expect(isPathAllowed("~/Pictures/photo.png", [])).toBe(false);
  });

  it('accepts everything when allowlist is ["/"] (unrestricted opt-in)', () => {
    expect(isPathAllowed("/etc/hosts.png", ["/"])).toBe(true);
    expect(isPathAllowed("/tmp/anywhere/photo.jpg", ["/"])).toBe(true);
  });

  it("accepts paths matching a tilde-rooted prefix", () => {
    expect(isPathAllowed("~/Pictures/logo.png", ["~/Pictures/"])).toBe(true);
    expect(isPathAllowed(`${home}/Pictures/logo.png`, ["~/Pictures/"])).toBe(true);
  });

  it("rejects paths whose prefix is shared but distinct (no trailing-slash collision)", () => {
    // ~/Picturesx/foo should NOT match ~/Pictures because of the
    // trailing-slash normalisation.
    expect(isPathAllowed("~/Picturesx/foo.png", ["~/Pictures/"])).toBe(false);
    expect(isPathAllowed("~/Picturesx/foo.png", ["~/Pictures"])).toBe(false);
  });

  it("matches any of multiple allowlist entries", () => {
    const allow = ["~/Pictures/", "~/Documents/", "/var/sycamore/shared/"];
    expect(isPathAllowed("~/Documents/spec.png", allow)).toBe(true);
    expect(isPathAllowed("/var/sycamore/shared/x.jpg", allow)).toBe(true);
    expect(isPathAllowed("/etc/x.png", allow)).toBe(false);
  });
});

// ── extractImageAttachments (integration) ─────────────────────────

describe("extractImageAttachments (requires ImageMagick)", () => {
  let scratch: string;
  let imAvailable = false;

  beforeAll(async () => {
    imAvailable = await imageMagickAvailable();
  });

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "sycamore-attachments-"));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("returns empty result when the text has no paths", async () => {
    const result = await extractImageAttachments("just words", { allowlist: [scratch + "/"] });
    expect(result.images).toEqual([]);
    expect(result.rejected).toEqual([]);
  });

  it("loads + scales + base64-encodes an allowed image", async () => {
    if (!imAvailable) return;
    const img = join(scratch, "photo.png");
    await generateTestPng(img, 800, 600);

    const result = await extractImageAttachments(`look at ${img} please`, {
      allowlist: [`${scratch}/`],
    });

    expect(result.rejected).toEqual([]);
    expect(result.images).toHaveLength(1);
    expect(result.images[0].media_type).toBe("image/png");
    expect(result.images[0].data.length).toBeGreaterThan(0);
    // Base64 of a real PNG starts with iVBOR (the PNG magic bytes encoded).
    expect(result.images[0].data.startsWith("iVBOR")).toBe(true);
  });

  it("rejects a path that's outside the allowlist", async () => {
    const img = join(scratch, "photo.png");
    // Don't even generate the file — allowlist check happens first.
    const result = await extractImageAttachments(`look at ${img}`, {
      allowlist: ["/some/other/dir/"],
    });
    expect(result.images).toEqual([]);
    expect(result.rejected).toEqual([{ path: img, reason: "not_in_allowlist" }]);
  });

  it("rejects a path that doesn't exist on disk", async () => {
    const missing = join(scratch, "does-not-exist.png");
    const result = await extractImageAttachments(`look at ${missing}`, {
      allowlist: [`${scratch}/`],
    });
    expect(result.images).toEqual([]);
    expect(result.rejected[0]).toMatchObject({ path: missing, reason: "not_found" });
  });

  it("rejects a non-image file that happens to have an image extension", async () => {
    if (!imAvailable) return;
    // libmagic sniffs by content, not extension — a file named .png
    // whose bytes are plain text gets rejected as not_an_image.
    const fakePng = join(scratch, "fake.png");
    writeFileSync(fakePng, "this is not a PNG, just text\n");

    const result = await extractImageAttachments(`see ${fakePng}`, {
      allowlist: [`${scratch}/`],
    });
    expect(result.images).toEqual([]);
    expect(result.rejected[0]).toMatchObject({ path: fakePng, reason: "not_an_image" });
  });

  it("rejects a directory that matches the extension regex by coincidence", async () => {
    if (!imAvailable) return;
    // Create a directory ending in .png — the regex matches but the
    // stat check catches it.
    const dirAsPng = join(scratch, "looks-like.png");
    mkdirSync(dirAsPng);

    const result = await extractImageAttachments(`see ${dirAsPng}`, {
      allowlist: [`${scratch}/`],
    });
    expect(result.images).toEqual([]);
    expect(result.rejected[0]).toMatchObject({ path: dirAsPng, reason: "not_a_file" });
  });

  it("loads multiple images and preserves their declaration order", async () => {
    if (!imAvailable) return;
    const a = join(scratch, "a.png");
    const b = join(scratch, "b.jpg");
    await generateTestPng(a, 600, 400);
    await execFileAsync("convert", ["-size", "600x400", "xc:white", b]);

    const result = await extractImageAttachments(`first ${a}, then ${b}`, {
      allowlist: [`${scratch}/`],
    });

    expect(result.rejected).toEqual([]);
    expect(result.images).toHaveLength(2);
    expect(result.images[0].media_type).toBe("image/png");
    expect(result.images[1].media_type).toBe("image/jpeg");
  });

  it("partial success: returns the good images and reports the bad ones", async () => {
    if (!imAvailable) return;
    const good = join(scratch, "good.png");
    const missing = join(scratch, "missing.png");
    await generateTestPng(good, 400, 300);

    const result = await extractImageAttachments(`good ${good} bad ${missing}`, {
      allowlist: [`${scratch}/`],
    });

    expect(result.images).toHaveLength(1);
    expect(result.images[0].media_type).toBe("image/png");
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]).toMatchObject({ path: missing, reason: "not_found" });
  });
});
