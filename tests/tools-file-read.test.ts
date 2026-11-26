import { describe, it, expect, beforeEach, afterEach, beforeAll } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { promisify } from "node:util";
import { fileReadTool } from "../src/tools/file-read/tool.js";
import type { ToolContext } from "../src/tools/types.js";
import { rethrowUnlessErrno } from "../src/lib/expected-errors.js";

const execFileAsync = promisify(execFile);

const ctx = { env: "development" as const, flow: "conversation" as const };

const visionCtx: ToolContext = { ...ctx, modelModalities: "text+image" };
const textOnlyCtx: ToolContext = { ...ctx, modelModalities: "text" };

async function commandAvailable(command: string, versionFlag: string): Promise<boolean> {
  try {
    await execFileAsync(command, [versionFlag]);
    return true;
  } catch (error) {
    rethrowUnlessErrno(error, "ENOENT");
    return false;
  }
}

async function generateTestImage(path: string, width: number, height: number): Promise<void> {
  await execFileAsync("convert", ["-size", `${width}x${height}`, "xc:white", path]);
}

async function imageWidth(base64: string): Promise<number> {
  const scratch = await mkdtemp(join(tmpdir(), "sycamore-file-read-identify-"));
  try {
    const imagePath = join(scratch, "sent.png");
    await writeFile(imagePath, Buffer.from(base64, "base64"));
    const { stdout } = await execFileAsync("identify", ["-format", "%w", imagePath]);
    return Number(stdout.trim());
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

describe("file_read tool", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), "sycamore-file-read-"));
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  // ── Basic reads ───────────────────────────────────────────────

  it("reads a small text file", async () => {
    const filePath = join(testDir, "hello.txt");
    await writeFile(filePath, "Hello, world!\n");

    const result = await fileReadTool.handler({ path: filePath }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.content).toBe("Hello, world!\n");
    expect(result.content.size_bytes).toBe(14);
    expect(result.content.truncated).toBe(false);
  });

  it("reads a multi-line file and reports total lines", async () => {
    const filePath = join(testDir, "lines.txt");
    await writeFile(filePath, "line 1\nline 2\nline 3\n");

    const result = await fileReadTool.handler({ path: filePath }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.total_lines).toBe(4); // trailing newline creates an empty final line
  });

  it("reads an empty file", async () => {
    const filePath = join(testDir, "empty.txt");
    await writeFile(filePath, "");

    const result = await fileReadTool.handler({ path: filePath }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.content).toBe("");
    expect(result.content.size_bytes).toBe(0);
  });

  // ── Path resolution ───────────────────────────────────────────

  it("resolves absolute paths", async () => {
    const filePath = join(testDir, "absolute.txt");
    await writeFile(filePath, "ok");

    const result = await fileReadTool.handler({ path: filePath }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.path).toBe(filePath);
  });

  it("resolves tilde paths", async () => {
    // The home directory always exists and is a directory, so this doesn't
    // depend on what the test user's home holds (~/.sycamore may not exist
    // on a fresh checkout or a CI runner).
    const result = await fileReadTool.handler({ path: "~" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NOT_A_FILE");
    expect(result.content.path).toBe(homedir());
  });

  it("resolves relative paths from the home directory", async () => {
    // We can't easily test this without writing to ~, so verify the error
    // message contains the resolved path.
    const result = await fileReadTool.handler({ path: "nonexistent-file-abc123.txt" }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NOT_FOUND");
    expect(result.content.path).toBe(join(homedir(), "nonexistent-file-abc123.txt"));
  });

  // ── Error handling ────────────────────────────────────────────

  it("returns NOT_FOUND for a missing file", async () => {
    const result = await fileReadTool.handler({ path: join(testDir, "nope.txt") }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NOT_FOUND");
  });

  it("returns NOT_A_FILE for a directory", async () => {
    const dirPath = join(testDir, "subdir");
    await mkdir(dirPath);

    const result = await fileReadTool.handler({ path: dirPath }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NOT_A_FILE");
  });

  it("returns BINARY_FILE for a file with null bytes", async () => {
    const filePath = join(testDir, "binary.bin");
    const buf = Buffer.from([0x48, 0x65, 0x6c, 0x00, 0x6f]); // "Hel\0o"
    await writeFile(filePath, buf);

    const result = await fileReadTool.handler({ path: filePath }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("BINARY_FILE");
  });

  it("includes the detected mime type in the BINARY_FILE error", async () => {
    // A 24-byte SQLite-shaped header is the minimum libmagic needs
    // to classify the file as application/vnd.sqlite3 rather than
    // the generic octet-stream — exercising the richer error path.
    const filePath = join(testDir, "fake.sqlite");
    await writeFile(
      filePath,
      Buffer.concat([
        Buffer.from("SQLite format 3\x00", "binary"),
        Buffer.from([0x10, 0x00, 0x01, 0x01, 0x00, 0x40, 0x20, 0x20]),
      ]),
    );

    const result = await fileReadTool.handler({ path: filePath }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("BINARY_FILE");
    // The message should name the mime so the agent knows what kind
    // of binary it is (and could route to a format-specific tool).
    expect(result.error?.message).toMatch(/sqlite/i);
    expect(result.error?.message).toMatch(/shell_exec/);
  });

  // ── Image mode ────────────────────────────────────────────────

  describe("image files", () => {
    let hasImageTools = false;

    beforeAll(async () => {
      const hasConvert = await commandAvailable("convert", "-version");
      const hasFile = await commandAvailable("file", "--version");
      hasImageTools = hasConvert && hasFile;
    });

    it("returns a metadata text block and an image block when the model can see images", async () => {
      if (!hasImageTools) return;
      const filePath = join(testDir, "chart.png");
      await generateTestImage(filePath, 64, 32);

      const result = await fileReadTool.handler({ path: filePath }, visionCtx);
      expect(result.success).toBe(true);
      expect(result.content.media_type).toBe("image/png");
      expect(result.content.total_lines).toBe(0);
      expect(result.contentBlocks).toHaveLength(2);
      const [metadata, image] = result.contentBlocks ?? [];
      expect(metadata.type).toBe("text");
      if (metadata.type !== "text") return;
      expect(JSON.parse(metadata.text)).toEqual(result.content);
      expect(image.type).toBe("image");
      if (image.type !== "image") return;
      expect(image.media_type).toBe("image/png");
      expect(image.data.length).toBeGreaterThan(0);
    });

    it("scales an image larger than the LLM edge limit down to 2000px", async () => {
      if (!hasImageTools) return;
      const filePath = join(testDir, "big.png");
      await generateTestImage(filePath, 3000, 1000);

      const result = await fileReadTool.handler({ path: filePath }, visionCtx);
      expect(result.success).toBe(true);
      const image = result.contentBlocks?.[1];
      if (image?.type !== "image") throw new Error("expected an image block");
      expect(await imageWidth(image.data)).toBe(2000);
    });

    it("refuses with VISION_REQUIRED when the model is text-only", async () => {
      if (!hasImageTools) return;
      const filePath = join(testDir, "photo.png");
      await generateTestImage(filePath, 16, 16);

      const result = await fileReadTool.handler({ path: filePath }, textOnlyCtx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("VISION_REQUIRED");
      expect(result.error?.message).toMatch(/image\/png/);
      expect(result.contentBlocks).toBeUndefined();
    });

    it("refuses with VISION_REQUIRED when the model's modalities are unknown", async () => {
      if (!hasImageTools) return;
      const filePath = join(testDir, "unknown.png");
      await generateTestImage(filePath, 16, 16);

      const result = await fileReadTool.handler({ path: filePath }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("VISION_REQUIRED");
    });

    it("trusts libmagic over the extension, so a text file named .png reads as text", async () => {
      if (!hasImageTools) return;
      const filePath = join(testDir, "not-really.png");
      await writeFile(filePath, "just some text\n");

      const result = await fileReadTool.handler({ path: filePath }, visionCtx);
      expect(result.success).toBe(true);
      expect(result.content.content).toBe("just some text\n");
      expect(result.contentBlocks).toBeUndefined();
    });

    it("still returns BINARY_FILE for non-image binaries on a vision model", async () => {
      const filePath = join(testDir, "vision-binary.bin");
      await writeFile(filePath, Buffer.from([0x48, 0x65, 0x6c, 0x00, 0x6f]));

      const result = await fileReadTool.handler({ path: filePath }, visionCtx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("BINARY_FILE");
    });
  });

  // ── Line ranges ───────────────────────────────────────────────

  it("reads a specific line range", async () => {
    const filePath = join(testDir, "ranged.txt");
    await writeFile(filePath, "line 1\nline 2\nline 3\nline 4\nline 5\n");

    const result = await fileReadTool.handler({ path: filePath, start_line: 2, end_line: 4 }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.content).toBe("line 2\nline 3\nline 4");
    expect(result.content.line_range).toEqual({ start: 2, end: 4 });
  });

  it("reads from start_line to end of file when end_line is omitted", async () => {
    const filePath = join(testDir, "from-start.txt");
    await writeFile(filePath, "a\nb\nc\nd\n");

    const result = await fileReadTool.handler({ path: filePath, start_line: 3 }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.content).toBe("c\nd\n");
  });

  it("reads from beginning to end_line when start_line is omitted", async () => {
    const filePath = join(testDir, "to-end.txt");
    await writeFile(filePath, "a\nb\nc\nd\n");

    const result = await fileReadTool.handler({ path: filePath, end_line: 2 }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.content).toBe("a\nb");
  });

  it("clamps line range to file bounds", async () => {
    const filePath = join(testDir, "short.txt");
    await writeFile(filePath, "only\ntwo\n");

    const result = await fileReadTool.handler(
      { path: filePath, start_line: 1, end_line: 100 },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(result.content.line_range?.end).toBeLessThanOrEqual(3); // "only\ntwo\n" = 3 lines
  });

  // ── Truncation ────────────────────────────────────────────────

  it("truncates files exceeding the max size", async () => {
    const filePath = join(testDir, "large.txt");
    // Create a file that's just over the limit.
    const smallLimit = 100;
    const content = "x".repeat(200) + "\n";
    await writeFile(filePath, content);

    const result = await fileReadTool.handler({ path: filePath, max_bytes: smallLimit }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.truncated).toBe(true);
    expect(result.content.content).toContain("[Truncated:");
    expect(result.content.size_bytes).toBe(content.length);
  });

  // ── Tool metadata ─────────────────────────────────────────────

  it("has the expected metadata", () => {
    expect(fileReadTool.name).toBe("file_read");
    expect(fileReadTool.category).toBe("system");
    expect(fileReadTool.capability_tags).toContain("reads_filesystem");
    expect(fileReadTool.dev_only).toBe(false);
    expect(fileReadTool.mcp_exposable).toBe(false);
    expect(fileReadTool.cost_hint).toBe("cheap");
  });

  it("produces a valid canonical schema", () => {
    const schema = fileReadTool.toCanonicalSchema();
    expect(schema.name).toBe("file_read");
    expect(schema.input_schema).toHaveProperty("properties");
  });
});
