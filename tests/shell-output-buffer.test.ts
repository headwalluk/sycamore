import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile, utimes, readdir } from "node:fs/promises";
import { chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bufferStream,
  ensureShellOutputDir,
  pruneShellOutputBuffers,
  type OutputBufferConfig,
} from "../src/tools/shell-exec/output-buffer.js";
import { toolResultRedactor } from "../src/lib/secret-redactor.js";

describe("shell_exec bounded output (M47)", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "sycamore-shellbuf-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function config(overrides: Partial<OutputBufferConfig> = {}): OutputBufferConfig {
    return { dir, maxInlineTokens: 5, headLines: 2, tailLines: 1, ...overrides };
  }

  // ── bufferStream ───────────────────────────────────────────────

  it("returns small text inline verbatim but still writes it to a file (always-write)", async () => {
    const result = await bufferStream("ok", "stdout", config({ maxInlineTokens: 1000 }));
    expect(result.text).toBe("ok"); // inline is the full text, not snipped
    expect(result.truncated).toBe(false);
    expect(result.file).toBeDefined(); // but the full output is persisted
    expect(await readFile(result.file as string, "utf8")).toBe("ok");
    expect(await readdir(dir)).toHaveLength(1);
  });

  it("redacts a known secret from the file and the inline text, small or snipped", async () => {
    const fakeKey = "sk-ant-fake-buffer-0123456789";
    const label = "providers.anthropic.api_key";
    toolResultRedactor.add(label, fakeKey);
    const many = Array.from({ length: 10 }, (unusedValue, index) => `line-${index} ${fakeKey}`);

    try {
      const small = await bufferStream(
        `key=${fakeKey}`,
        "stdout",
        config({ maxInlineTokens: 1000 }),
      );
      const large = await bufferStream(many.join("\n"), "stdout", config());

      for (const result of [small, large]) {
        const onDisk = await readFile(result.file as string, "utf8");
        expect(onDisk).not.toContain(fakeKey);
        expect(onDisk).toContain(`[redacted secret: ${label}]`);
        expect(result.text).not.toContain(fakeKey);
      }
    } finally {
      toolResultRedactor.remove(label);
    }
  });

  it("does not write a file for empty output", async () => {
    const result = await bufferStream("", "stderr", config());
    expect(result.text).toBe("");
    expect(result.truncated).toBe(false);
    expect(result.file).toBeUndefined();
    expect(await readdir(dir)).toHaveLength(0);
  });

  it("buffers large text: head + __SNIPPED__ + tail inline, full output in the file", async () => {
    const lines = Array.from({ length: 10 }, (unusedValue, index) => `line-${index}`);
    const full = lines.join("\n");

    const result = await bufferStream(full, "stdout", config());

    expect(result.truncated).toBe(true);
    expect(result.file).toBeDefined();
    // Inline shows the first 2 and the last 1 line, with the marker between.
    expect(result.text).toContain("line-0");
    expect(result.text).toContain("line-1");
    expect(result.text).toContain("__SNIPPED__");
    expect(result.text).toContain("line-9");
    expect(result.text).not.toContain("line-5"); // a snipped middle line
    expect(result.text).toContain("Full output buffered to:");
    expect(result.text).toContain("do NOT re-run the command");
    // The file holds the complete output.
    expect(await readFile(result.file as string, "utf8")).toBe(full);
  });

  it("writes buffered files owner-private (0600)", async () => {
    const big = Array.from({ length: 40 }, (unusedValue, index) => `x${index}`).join("\n");
    const result = await bufferStream(big, "stdout", config());
    const mode = statSync(result.file as string).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("buffers binary output as a one-line note rather than raw bytes", async () => {
    // A NUL byte marks the stream as binary (built via char code, no literal).
    const binary = "PNG" + String.fromCharCode(0) + "raw-bytes-not-text";
    const result = await bufferStream(binary, "stdout", config());
    expect(result.truncated).toBe(true);
    expect(result.file).toBeDefined();
    expect(result.text).toContain("[binary stdout:");
    expect(result.text).toContain("buffered to");
    expect(result.text).not.toContain("__SNIPPED__");
  });

  it("bounds a single enormous line (minified-JSON shape) rather than inlining it whole", async () => {
    const blob = "x".repeat(5000); // one line, no newlines, well over the token cap
    const result = await bufferStream(blob, "stdout", config());
    expect(result.truncated).toBe(true);
    // The inline slice must be a small fraction of the blob, not the whole thing.
    expect(result.text.length).toBeLessThan(500);
    expect(await readFile(result.file as string, "utf8")).toBe(blob);
  });

  // ── ensureShellOutputDir (the 0700 gate) ───────────────────────

  it("creates the buffer dir owner-private (0700)", async () => {
    const target = join(dir, "shell-output");
    ensureShellOutputDir(target);
    expect(statSync(target).mode & 0o777).toBe(0o700);
  });

  it("repairs a group/world-accessible buffer dir to 0700", async () => {
    const target = join(dir, "loose");
    await mkdir(target);
    chmodSync(target, 0o755);
    ensureShellOutputDir(target);
    expect(statSync(target).mode & 0o777).toBe(0o700);
  });

  // ── pruneShellOutputBuffers (the shell_output sweep) ────────────

  it("reaps buffer files older than the retention window, keeps recent ones", async () => {
    const now = "2026-07-04T12:00:00.000Z";
    const old = join(dir, "old-stdout.txt");
    const fresh = join(dir, "fresh-stdout.txt");
    await writeFile(old, "old");
    await writeFile(fresh, "fresh");
    // Backdate the old file to 48h before `now`.
    const oldTime = new Date("2026-07-02T12:00:00.000Z");
    await utimes(old, oldTime, oldTime);

    const result = await pruneShellOutputBuffers(dir, {
      retentionHours: 24,
      dryRun: false,
      now,
    });

    expect(result.eligible).toBe(1);
    expect(result.removed).toBe(1);
    await expect(stat(old)).rejects.toThrow();
    expect((await stat(fresh)).isFile()).toBe(true);
  });

  it("dry run counts eligible files but removes nothing", async () => {
    const now = "2026-07-04T12:00:00.000Z";
    const old = join(dir, "old-stdout.txt");
    await writeFile(old, "old");
    const oldTime = new Date("2026-07-01T12:00:00.000Z");
    await utimes(old, oldTime, oldTime);

    const result = await pruneShellOutputBuffers(dir, { retentionHours: 24, dryRun: true, now });

    expect(result.eligible).toBe(1);
    expect(result.removed).toBe(0);
    expect((await stat(old)).isFile()).toBe(true);
  });

  it("is a no-op when the buffer dir does not exist", async () => {
    const result = await pruneShellOutputBuffers(join(dir, "nope"), {
      retentionHours: 24,
      dryRun: false,
    });
    expect(result).toEqual({ eligible: 0, removed: 0, bytesFreed: 0 });
  });
});
