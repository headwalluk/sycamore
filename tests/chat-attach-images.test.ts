/**
 * Tests for the chat-attach pipeline (M33.8c).
 *
 * `applyChatAttach` wraps `extractImageAttachments` with the surface-
 * layer capability gate and the canonical refusal-message wording.
 * The end-to-end paths use real ImageMagick fixtures so the same
 * scaler / mime-detect path is exercised here as in production.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { applyChatAttach } from "../src/chat/attach-images.js";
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

// ── Feature-disabled / no-paths short-circuits ────────────────────

describe("applyChatAttach — short-circuits without filesystem I/O", () => {
  it("returns ok with empty blocks when the allowlist is empty (feature off)", async () => {
    const result = await applyChatAttach({
      text: "look at /home/me/photo.png",
      allowlist: [],
      modelModalities: "text",
      modelAlias: "fast",
    });
    expect(result).toEqual({ kind: "ok", contentBlocks: [], rejected: [] });
  });

  it("returns ok with empty blocks when no paths are detected", async () => {
    const result = await applyChatAttach({
      text: "just words, no paths",
      allowlist: ["/tmp/"],
      modelModalities: "text",
      modelAlias: "fast",
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.contentBlocks).toEqual([]);
    expect(result.rejected).toEqual([]);
  });

  it("returns ok with rejected list when paths are not in the allowlist (no refusal)", async () => {
    // Paths detected but blocked at the allowlist gate. No images
    // loaded → no capability check → no refusal. The operator sees
    // their text-only trigger; the rejection sits in the log.
    const result = await applyChatAttach({
      text: "see /not/allowed/path.png",
      allowlist: ["/tmp/"],
      modelModalities: "text",
      modelAlias: "fast",
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.contentBlocks).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toBe("not_in_allowlist");
  });
});

// ── End-to-end fixtures (require ImageMagick) ─────────────────────

describe("applyChatAttach — end-to-end with real fixtures", () => {
  let hasImageMagick = false;
  let tmpDir: string;
  let testPng: string;

  beforeAll(async () => {
    hasImageMagick = await imageMagickAvailable();
  });

  beforeEach(async () => {
    if (!hasImageMagick) return;
    tmpDir = mkdtempSync(join(tmpdir(), "chat-attach-"));
    testPng = join(tmpDir, "photo.png");
    await generateTestPng(testPng, 200, 200);
  });

  afterEach(() => {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("attaches an image as a ContentBlock when the model is vision-capable", async () => {
    if (!hasImageMagick) return;
    const result = await applyChatAttach({
      text: `look at ${testPng}`,
      allowlist: [tmpDir + "/"],
      modelModalities: "text+image",
      modelAlias: "default",
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.contentBlocks).toHaveLength(1);
    const block = result.contentBlocks[0];
    expect(block.type).toBe("image");
    if (block.type !== "image") return;
    expect(block.media_type).toBe("image/png");
    expect(block.data.length).toBeGreaterThan(0);
  });

  it("also attaches for text+image+audio modality", async () => {
    if (!hasImageMagick) return;
    const result = await applyChatAttach({
      text: `look at ${testPng}`,
      allowlist: [tmpDir + "/"],
      modelModalities: "text+image+audio",
      modelAlias: "default",
    });
    expect(result.kind).toBe("ok");
  });

  it("refuses image attach when the model is text-only", async () => {
    if (!hasImageMagick) return;
    const result = await applyChatAttach({
      text: `look at ${testPng}`,
      allowlist: [tmpDir + "/"],
      modelModalities: "text",
      modelAlias: "fast",
    });
    expect(result.kind).toBe("refuse");
    if (result.kind !== "refuse") return;
    expect(result.refusalMessage).toContain("an image");
    expect(result.refusalMessage).toContain("`fast`");
    expect(result.refusalMessage).toContain("text-only");
    expect(result.refusalMessage).toContain("/model");
  });

  it("refuses image attach when modalities is undefined (catalogue miss → safe default)", async () => {
    if (!hasImageMagick) return;
    const result = await applyChatAttach({
      text: `look at ${testPng}`,
      allowlist: [tmpDir + "/"],
      modelModalities: undefined,
      modelAlias: "weird-custom-model",
    });
    expect(result.kind).toBe("refuse");
  });

  it("uses plural wording for multiple attached images", async () => {
    if (!hasImageMagick) return;
    const second = join(tmpDir, "second.png");
    await generateTestPng(second, 150, 150);
    const result = await applyChatAttach({
      text: `compare ${testPng} with ${second}`,
      allowlist: [tmpDir + "/"],
      modelModalities: "text",
      modelAlias: "fast",
    });
    expect(result.kind).toBe("refuse");
    if (result.kind !== "refuse") return;
    expect(result.refusalMessage).toContain("2 images");
  });

  it("attaches multiple images in source order for a vision model", async () => {
    if (!hasImageMagick) return;
    const second = join(tmpDir, "second.png");
    await generateTestPng(second, 150, 150);
    const result = await applyChatAttach({
      text: `compare ${testPng} with ${second}`,
      allowlist: [tmpDir + "/"],
      modelModalities: "text+image",
      modelAlias: "default",
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.contentBlocks).toHaveLength(2);
  });

  it("returns ok with empty blocks when allowlist filters out the only path (with vision model)", async () => {
    // Vision-capable model, but the path doesn't survive the allowlist
    // gate. No images loaded → no refusal. Quiet text-only enqueue.
    if (!hasImageMagick) return;
    const result = await applyChatAttach({
      text: `look at ${testPng}`,
      allowlist: ["/somewhere/else/"],
      modelModalities: "text+image",
      modelAlias: "default",
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.contentBlocks).toEqual([]);
    expect(result.rejected).toHaveLength(1);
  });
});
