import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneFilesOlderThan } from "../src/lib/prune-old-files.js";

const NOW = "2026-09-27T12:00:00.000Z";

describe("pruneFilesOlderThan", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prune-files-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Write a file whose mtime is `hoursAgo` before NOW. */
  function fileAged(name: string, hoursAgo: number, bytes = 10): void {
    const path = join(dir, name);
    writeFileSync(path, "x".repeat(bytes));
    const when = new Date(new Date(NOW).getTime() - hoursAgo * 3600_000);
    utimesSync(path, when, when);
  }

  it("removes files older than the window, keeps newer ones and subdirectories", async () => {
    fileAged("old-request.json", 200, 100);
    fileAged("recent-request.json", 2);
    mkdirSync(join(dir, "subdir"));

    const result = await pruneFilesOlderThan(dir, {
      retentionHours: 168,
      dryRun: false,
      now: NOW,
      label: "captures",
    });

    expect(result).toEqual({ eligible: 1, removed: 1, bytesFreed: 100 });
    expect(existsSync(join(dir, "old-request.json"))).toBe(false);
    expect(existsSync(join(dir, "recent-request.json"))).toBe(true);
    expect(existsSync(join(dir, "subdir"))).toBe(true);
  });

  it("counts without deleting on a dry run", async () => {
    fileAged("old.json", 200);
    const result = await pruneFilesOlderThan(dir, {
      retentionHours: 168,
      dryRun: true,
      now: NOW,
      label: "captures",
    });
    expect(result).toEqual({ eligible: 1, removed: 0, bytesFreed: 0 });
    expect(existsSync(join(dir, "old.json"))).toBe(true);
  });

  it("treats a missing directory as empty", async () => {
    const result = await pruneFilesOlderThan(join(dir, "nope"), {
      retentionHours: 1,
      dryRun: false,
      label: "captures",
    });
    expect(result).toEqual({ eligible: 0, removed: 0, bytesFreed: 0 });
  });
});
