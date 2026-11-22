/**
 * Tests for `src/lib/mime.ts` — the canonical MIME-type detection +
 * classification helpers. Lifted from the old
 * `tools-file-read-mime-detect.test.ts` in M33.3, with new coverage
 * for `isImageMime`.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectMimeType, isImageMime, isTextLikeMime } from "../src/lib/mime.js";

describe("isTextLikeMime", () => {
  it("accepts every text/* mime", () => {
    expect(isTextLikeMime("text/plain")).toBe(true);
    expect(isTextLikeMime("text/csv")).toBe(true);
    expect(isTextLikeMime("text/markdown")).toBe(true);
    expect(isTextLikeMime("text/x-anything-future")).toBe(true);
  });

  it("accepts the explicit application/* allowlist", () => {
    expect(isTextLikeMime("application/json")).toBe(true);
    expect(isTextLikeMime("application/javascript")).toBe(true);
    expect(isTextLikeMime("application/xml")).toBe(true);
    expect(isTextLikeMime("application/x-shellscript")).toBe(true);
    expect(isTextLikeMime("application/x-yaml")).toBe(true);
    expect(isTextLikeMime("application/toml")).toBe(true);
  });

  it("accepts the +xml / +json / +yaml suffix family", () => {
    expect(isTextLikeMime("application/atom+xml")).toBe(true);
    expect(isTextLikeMime("application/ld+json")).toBe(true);
    expect(isTextLikeMime("application/something+yaml")).toBe(true);
  });

  it("treats inode/x-empty as readable (zero-byte files)", () => {
    expect(isTextLikeMime("inode/x-empty")).toBe(true);
  });

  it("accepts every message/* mime (rfc822, news, http, etc.)", () => {
    // mu4e article files and similar mail-shaped dumps come back as
    // message/rfc822 from libmagic; the message/* family is text by spec.
    expect(isTextLikeMime("message/rfc822")).toBe(true);
    expect(isTextLikeMime("message/news")).toBe(true);
    expect(isTextLikeMime("message/http")).toBe(true);
    expect(isTextLikeMime("message/global")).toBe(true);
  });

  it("refuses obvious binary mimes", () => {
    expect(isTextLikeMime("application/octet-stream")).toBe(false);
    expect(isTextLikeMime("application/vnd.sqlite3")).toBe(false);
    expect(isTextLikeMime("application/pdf")).toBe(false);
    expect(isTextLikeMime("application/zip")).toBe(false);
    expect(isTextLikeMime("image/png")).toBe(false);
    expect(isTextLikeMime("audio/mpeg")).toBe(false);
    expect(isTextLikeMime("video/mp4")).toBe(false);
  });
});

describe("isImageMime", () => {
  it("accepts the four image formats Sycamore handles natively", () => {
    expect(isImageMime("image/jpeg")).toBe(true);
    expect(isImageMime("image/png")).toBe(true);
    expect(isImageMime("image/webp")).toBe(true);
    expect(isImageMime("image/gif")).toBe(true);
  });

  it("rejects image formats outside the supported set", () => {
    // No HEIC / AVIF / SVG / TIFF — none of these are in any provider's
    // vision-input contract that we currently care about. Add when a
    // provider supports them and an operator hits the gap.
    expect(isImageMime("image/heic")).toBe(false);
    expect(isImageMime("image/avif")).toBe(false);
    expect(isImageMime("image/svg+xml")).toBe(false);
    expect(isImageMime("image/tiff")).toBe(false);
    expect(isImageMime("image/bmp")).toBe(false);
  });

  it("rejects non-image mimes", () => {
    expect(isImageMime("text/plain")).toBe(false);
    expect(isImageMime("application/pdf")).toBe(false);
    expect(isImageMime("audio/mpeg")).toBe(false);
    expect(isImageMime("video/mp4")).toBe(false);
    expect(isImageMime("")).toBe(false);
  });
});

describe("detectMimeType", () => {
  let tmpRoot: string | undefined;

  afterEach(() => {
    if (tmpRoot) {
      rmSync(tmpRoot, { recursive: true, force: true });
      tmpRoot = undefined;
    }
  });

  function fixture(name: string, content: Buffer | string): string {
    if (!tmpRoot) tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-lib-mime-"));
    const filePath = join(tmpRoot, name);
    writeFileSync(filePath, content);
    return filePath;
  }

  it("returns a text/* mime for a UTF-8 text file", async () => {
    const path = fixture("notes.txt", "hello world\n");
    const result = await detectMimeType(path);
    expect(result.available).toBe(true);
    if (result.available) expect(result.mime.startsWith("text/")).toBe(true);
  });

  it("returns application/json for a JSON file", async () => {
    const path = fixture("doc.json", '{"hello": "world"}\n');
    const result = await detectMimeType(path);
    expect(result.available).toBe(true);
    if (result.available) expect(result.mime).toBe("application/json");
  });

  it("returns a binary mime for null-byte content", async () => {
    const path = fixture("binary.bin", Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6f]));
    const result = await detectMimeType(path);
    expect(result.available).toBe(true);
    if (result.available) {
      // libmagic typically labels short binaries as octet-stream.
      // The contract is `isTextLikeMime` rejects it, not the exact mime.
      expect(isTextLikeMime(result.mime)).toBe(false);
    }
  });

  it("recognises a SQLite-shaped header as application/vnd.sqlite3", async () => {
    // SQLite files start with "SQLite format 3\x00" followed by a
    // 16-bit page-size field and other metadata. 24 bytes is the
    // minimum libmagic needs to confidently classify the file as
    // application/vnd.sqlite3 rather than the generic octet-stream.
    const header = Buffer.concat([
      Buffer.from("SQLite format 3\x00", "binary"),
      Buffer.from([0x10, 0x00, 0x01, 0x01, 0x00, 0x40, 0x20, 0x20]),
    ]);
    const path = fixture("fake.sqlite", header);
    const result = await detectMimeType(path);
    expect(result.available).toBe(true);
    if (result.available) {
      expect(result.mime).toMatch(/sqlite/);
      expect(isTextLikeMime(result.mime)).toBe(false);
    }
  });

  it("returns inode/x-empty for a zero-byte file", async () => {
    const path = fixture("empty.txt", "");
    const result = await detectMimeType(path);
    expect(result.available).toBe(true);
    if (result.available) expect(result.mime).toBe("inode/x-empty");
  });
});
