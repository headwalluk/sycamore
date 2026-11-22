import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteFileSync } from "../src/lib/atomic-write.js";

describe("atomicWriteFileSync", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-atomic-"));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("writes a fresh file when the target doesn't exist", () => {
    const path = join(tmpRoot, "fresh.md");
    atomicWriteFileSync(path, "hello\n");
    expect(readFileSync(path, "utf-8")).toBe("hello\n");
  });

  it("replaces an existing file with the new content", () => {
    const path = join(tmpRoot, "replace.md");
    writeFileSync(path, "old content\n");
    atomicWriteFileSync(path, "new content\n");
    expect(readFileSync(path, "utf-8")).toBe("new content\n");
  });

  it("preserves the target's existing mode bits when replacing", () => {
    const path = join(tmpRoot, "preserve-mode.md");
    writeFileSync(path, "old\n");
    chmodSync(path, 0o600);

    atomicWriteFileSync(path, "new\n");

    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("uses the explicit mode option when provided, overriding inheritance", () => {
    const path = join(tmpRoot, "explicit-mode.md");
    writeFileSync(path, "old\n");
    chmodSync(path, 0o644);

    atomicWriteFileSync(path, "new\n", { mode: 0o600 });

    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("uses the explicit mode for fresh files too", () => {
    const path = join(tmpRoot, "fresh-mode.md");
    atomicWriteFileSync(path, "secret\n", { mode: 0o600 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("doesn't leave temp files behind on success", () => {
    const path = join(tmpRoot, "no-temp.md");
    atomicWriteFileSync(path, "content\n");

    const entries = readdirSync(tmpRoot);
    // Only the target file — no stray .tmp siblings.
    expect(entries).toEqual(["no-temp.md"]);
  });

  it("doesn't corrupt the target when the write itself fails", () => {
    const path = join(tmpRoot, "survives-failure.md");
    writeFileSync(path, "original\n");

    // Force a failure: dirname doesn't exist, so the temp can't be
    // created. atomicWriteFileSync should throw, and the original
    // target should remain readable + intact.
    const bogusPath = join(tmpRoot, "subdir-that-doesnt-exist", "f.md");
    expect(() => atomicWriteFileSync(bogusPath, "x\n")).toThrow();

    // Original target is untouched.
    expect(readFileSync(path, "utf-8")).toBe("original\n");
  });

  it("handles content larger than one filesystem block", () => {
    // Files >> 4 KB are where non-atomic writeFileSync is most
    // observably broken — a concurrent reader on Linux can see a
    // split write. Exercise the loop in atomicWriteFileSync that
    // handles short writes via writeSync's return value.
    const path = join(tmpRoot, "big.md");
    const big = "x".repeat(64 * 1024);
    atomicWriteFileSync(path, big);
    expect(readFileSync(path, "utf-8")).toBe(big);
  });

  it("accepts Buffer content", () => {
    const path = join(tmpRoot, "buffer.bin");
    const bytes = Buffer.from([0x53, 0x79, 0x63, 0x61, 0x6d, 0x6f, 0x72, 0x65]); // "Sycamore"
    atomicWriteFileSync(path, bytes);
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });
});
