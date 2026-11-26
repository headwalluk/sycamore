/**
 * Tests for `src/lib/image-scale.ts` — the shared ImageMagick wrapper.
 * Integration-shaped: every assertion exercises a real `convert`
 * subprocess against a generated test image. If ImageMagick isn't on
 * PATH the suite skips with a clear message rather than failing
 * confusingly.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { scaleImageForLLM, DEFAULT_MAX_EDGE } from "../src/lib/image-scale.js";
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

/** Generate a synthetic PNG of the given dimensions via ImageMagick. */
async function generateTestPng(path: string, width: number, height: number): Promise<void> {
  await execFileAsync("convert", ["-size", `${width}x${height}`, "xc:white", path]);
}

/** Generate a synthetic JPEG of the given dimensions via ImageMagick. */
async function generateTestJpeg(path: string, width: number, height: number): Promise<void> {
  await execFileAsync("convert", ["-size", `${width}x${height}`, "xc:white", path]);
}

/** Read dimensions of a buffer by writing it to disk and asking `identify`. */
async function dimensionsOfBuffer(
  buffer: Buffer,
  scratchDir: string,
): Promise<{ w: number; h: number }> {
  const p = join(scratchDir, `probe-${Date.now()}-${Math.random()}.bin`);
  await writeFile(p, buffer);
  const { stdout } = await execFileAsync("identify", ["-format", "%w %h", p]);
  const [w, h] = stdout.trim().split(" ").map(Number);
  return { w, h };
}

describe("scaleImageForLLM (requires ImageMagick)", () => {
  let scratch: string;
  let imAvailable = false;

  beforeAll(async () => {
    imAvailable = await imageMagickAvailable();
  });

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "sycamore-image-scale-"));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("scales a wide image down to fit the longest-edge target", async () => {
    if (!imAvailable) return;
    const input = join(scratch, "wide.png");
    await generateTestPng(input, 4000, 1000);

    const result = await scaleImageForLLM(input);

    expect(result.mediaType).toBe("image/png");
    expect(result.sizeBytes).toBe(result.buffer.byteLength);
    const dims = await dimensionsOfBuffer(result.buffer, scratch);
    expect(dims.w).toBe(DEFAULT_MAX_EDGE);
    expect(dims.h).toBe(500);
  });

  it("does not upscale images already smaller than the target", async () => {
    if (!imAvailable) return;
    const input = join(scratch, "small.png");
    await generateTestPng(input, 800, 600);

    const result = await scaleImageForLLM(input);

    const dims = await dimensionsOfBuffer(result.buffer, scratch);
    expect(dims.w).toBe(800);
    expect(dims.h).toBe(600);
  });

  it("preserves format across scaling (JPEG in → JPEG out)", async () => {
    if (!imAvailable) return;
    const input = join(scratch, "wide.jpg");
    await generateTestJpeg(input, 3000, 2000);

    const result = await scaleImageForLLM(input);

    expect(result.mediaType).toBe("image/jpeg");
    // JPEG magic bytes: FF D8 FF.
    expect(result.buffer[0]).toBe(0xff);
    expect(result.buffer[1]).toBe(0xd8);
    expect(result.buffer[2]).toBe(0xff);
  });

  it("accepts an explicit mediaType when input is a Buffer", async () => {
    if (!imAvailable) return;
    const input = join(scratch, "buf.png");
    await generateTestPng(input, 3000, 1500);
    const bytes = await readFile(input);

    const result = await scaleImageForLLM(bytes, { mediaType: "image/png" });

    expect(result.mediaType).toBe("image/png");
    const dims = await dimensionsOfBuffer(result.buffer, scratch);
    expect(dims.w).toBe(DEFAULT_MAX_EDGE);
  });

  it("honours a non-default maxEdge", async () => {
    if (!imAvailable) return;
    const input = join(scratch, "wide.png");
    await generateTestPng(input, 4000, 2000);

    const result = await scaleImageForLLM(input, { maxEdge: 1024 });

    const dims = await dimensionsOfBuffer(result.buffer, scratch);
    expect(dims.w).toBe(1024);
    expect(dims.h).toBe(512);
  });

  it("rejects a Buffer input without an explicit mediaType", async () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02]);
    await expect(scaleImageForLLM(bytes)).rejects.toThrow(/mediaType is required/);
  });

  it("rejects an unsupported mime type", async () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02]);
    await expect(scaleImageForLLM(bytes, { mediaType: "image/heic" })).rejects.toThrow(
      /unsupported mime type/i,
    );
  });

  it("surfaces an actionable error when convert is missing", async () => {
    // We can't easily uninstall ImageMagick mid-test, so this assertion
    // only fires when convert genuinely isn't present. The error path
    // is exercised in the wider system whenever an operator misses the
    // `apt install imagemagick` step.
    if (imAvailable) return;
    const bytes = Buffer.from("fake", "utf8");
    await expect(scaleImageForLLM(bytes, { mediaType: "image/png" })).rejects.toThrow(
      /apt install imagemagick/,
    );
  });
});

describe("scaleImageForLLM mime detection (path input)", () => {
  let scratch: string;
  let imAvailable = false;

  beforeAll(async () => {
    imAvailable = await imageMagickAvailable();
  });

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "sycamore-image-scale-"));
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("auto-detects mime type from the input path when not provided", async () => {
    if (!imAvailable) return;
    const input = join(scratch, "auto.png");
    await generateTestPng(input, 2500, 1500);

    const result = await scaleImageForLLM(input);

    expect(result.mediaType).toBe("image/png");
  });

  it("rejects a path whose detected mime is outside the supported image set", async () => {
    if (!imAvailable) return;
    const input = join(scratch, "text-not-image.txt");
    writeFileSync(input, "this is text, not an image");

    await expect(scaleImageForLLM(input)).rejects.toThrow(/unsupported mime type/i);
  });
});
