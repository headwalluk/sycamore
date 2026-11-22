import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { fileListTool } from "../src/tools/file-list.js";

const ctx = { env: "development" as const, flow: "conversation" as const };

describe("file_list tool", () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), "sycamore-file-list-"));
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  // ── Basic listing ─────────────────────────────────────────────

  it("lists files and directories in a directory", async () => {
    await writeFile(join(testDir, "file.txt"), "hello");
    await mkdir(join(testDir, "subdir"));

    const result = await fileListTool.handler({ path: testDir }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.entries).toHaveLength(2);

    const names = result.content.entries.map((e) => e.name);
    expect(names).toContain("file.txt");
    expect(names).toContain("subdir");
  });

  it("reports entry types correctly", async () => {
    await writeFile(join(testDir, "regular.txt"), "data");
    await mkdir(join(testDir, "dir"));

    const result = await fileListTool.handler({ path: testDir }, ctx);
    const file = result.content.entries.find((e) => e.name === "regular.txt");
    const dir = result.content.entries.find((e) => e.name === "dir");

    expect(file?.type).toBe("file");
    expect(dir?.type).toBe("directory");
  });

  it("reports symlinks as symlink type", async () => {
    await writeFile(join(testDir, "target.txt"), "data");
    await symlink(join(testDir, "target.txt"), join(testDir, "link.txt"));

    const result = await fileListTool.handler({ path: testDir, show_hidden: true }, ctx);
    const link = result.content.entries.find((e) => e.name === "link.txt");
    expect(link?.type).toBe("symlink");
  });

  it("includes size and modification time", async () => {
    await writeFile(join(testDir, "sized.txt"), "12345");

    const result = await fileListTool.handler({ path: testDir }, ctx);
    const entry = result.content.entries.find((e) => e.name === "sized.txt")!;
    expect(entry.size_bytes).toBe(5);
    expect(entry.modified_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("gives each entry's modification time in local and relative form, with as_of (M58)", async () => {
    await writeFile(join(testDir, "fresh.txt"), "new");

    const result = await fileListTool.handler({ path: testDir }, ctx);
    const entry = result.content.entries.find((e) => e.name === "fresh.txt")!;
    expect(entry.modified_local).toMatch(/^[A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
    expect(entry.modified_relative).toBe("just now");
    expect(result.content.as_of).toMatch(/^[A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
  });

  it("sorts entries alphabetically", async () => {
    await writeFile(join(testDir, "charlie.txt"), "");
    await writeFile(join(testDir, "alpha.txt"), "");
    await writeFile(join(testDir, "bravo.txt"), "");

    const result = await fileListTool.handler({ path: testDir }, ctx);
    const names = result.content.entries.map((e) => e.name);
    expect(names).toEqual(["alpha.txt", "bravo.txt", "charlie.txt"]);
  });

  // ── Hidden files ──────────────────────────────────────────────

  it("excludes hidden files by default", async () => {
    await writeFile(join(testDir, "visible.txt"), "");
    await writeFile(join(testDir, ".hidden"), "");

    const result = await fileListTool.handler({ path: testDir }, ctx);
    const names = result.content.entries.map((e) => e.name);
    expect(names).toContain("visible.txt");
    expect(names).not.toContain(".hidden");
  });

  it("includes hidden files when show_hidden is true", async () => {
    await writeFile(join(testDir, "visible.txt"), "");
    await writeFile(join(testDir, ".hidden"), "");

    const result = await fileListTool.handler({ path: testDir, show_hidden: true }, ctx);
    const names = result.content.entries.map((e) => e.name);
    expect(names).toContain("visible.txt");
    expect(names).toContain(".hidden");
  });

  // ── Truncation ────────────────────────────────────────────────

  it("truncates when entry count exceeds max_entries", async () => {
    for (let i = 0; i < 10; i++) {
      await writeFile(join(testDir, `file-${String(i).padStart(2, "0")}.txt`), "");
    }

    const result = await fileListTool.handler({ path: testDir, max_entries: 5 }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.entries).toHaveLength(5);
    expect(result.content.total_count).toBe(10);
    expect(result.content.truncated).toBe(true);
  });

  // ── Empty directory ───────────────────────────────────────────

  it("returns empty entries for an empty directory", async () => {
    const result = await fileListTool.handler({ path: testDir }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.entries).toEqual([]);
    expect(result.content.total_count).toBe(0);
  });

  // ── Path resolution ───────────────────────────────────────────

  it("resolves tilde-prefixed paths", async () => {
    // List the home directory itself — should work.
    const result = await fileListTool.handler({ path: "~" }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.path).toBe(homedir());
  });

  // ── Error handling ────────────────────────────────────────────

  it("returns NOT_FOUND for a nonexistent directory", async () => {
    const result = await fileListTool.handler({ path: join(testDir, "nope") }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NOT_FOUND");
  });

  it("returns NOT_A_DIRECTORY for a file path", async () => {
    const filePath = join(testDir, "not-a-dir.txt");
    await writeFile(filePath, "data");

    const result = await fileListTool.handler({ path: filePath }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NOT_A_DIRECTORY");
  });

  // ── Metadata ──────────────────────────────────────────────────

  it("has the expected metadata", () => {
    expect(fileListTool.name).toBe("file_list");
    expect(fileListTool.category).toBe("system");
    expect(fileListTool.capability_tags).toContain("reads_filesystem");
    expect(fileListTool.dev_only).toBe(false);
    expect(fileListTool.mcp_exposable).toBe(false);
  });
});
