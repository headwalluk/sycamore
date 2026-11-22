import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";

import Database from "better-sqlite3";

import { resolveBackupConfig, type ResolvedBackupConfig } from "../src/config/backup.js";
import { resolveDirectories } from "../src/directories.js";
import { backupMirror, buildMirrorDeps } from "../src/backup/index.js";
import { getBackupStatus } from "../src/backup/status.js";
import {
  formatBytes,
  formatDuration,
  formatStatus,
  registerBackupCommands,
} from "../src/cli/commands/backup.js";

const AGENT_USER = "zee";
const HOUR_MS = 60 * 60 * 1000;

describe("getBackupStatus", () => {
  let home: string;
  let config: ResolvedBackupConfig;
  let sqlitePath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sycamore-backup-status-"));
    const dirs = resolveDirectories({}, home);
    mkdirSync(dirs.data, { recursive: true });
    sqlitePath = join(dirs.data, "sycamore.sqlite");
    const db = new Database(sqlitePath);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    db.close();
    const resolved = resolveBackupConfig({ dir: "~/backups" }, dirs);
    if (resolved === undefined) throw new Error("fixture: backup config did not resolve");
    config = resolved;
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("reports nothing yet on a node that has never backed up", () => {
    const status = getBackupStatus(config, AGENT_USER);
    expect(status.lastMirror).toBeUndefined();
    expect(status.snapshots).toEqual({ count: 0, totalBytes: 0, newest: undefined });
    expect(formatStatus(status)).toEqual([
      `Backups dir: ${config.dir}`,
      "Mirror:      none yet",
      "Snapshots:   none yet",
    ]);
  });

  it("reports the last mirror and this agent's newest snapshot", async () => {
    const deps = buildMirrorDeps({
      client: "better-sqlite3",
      connection: { filename: sqlitePath },
    });
    const mirror = await backupMirror(config, deps, "test");

    mkdirSync(config.snapshotsDir, { recursive: true });
    const older = join(config.snapshotsDir, "zee-2026-09-28_01-00-00.tgz");
    const newer = join(config.snapshotsDir, "zee-2026-09-29_01-00-00-agent.tgz");
    writeFileSync(older, "1234");
    writeFileSync(newer, "123456");
    writeFileSync(join(config.snapshotsDir, "robin-2026-09-29_01-00-00.tgz"), "x");
    const now = new Date();
    const olderTime = new Date(now.getTime() - 48 * HOUR_MS);
    const newerTime = new Date(now.getTime() - 24 * HOUR_MS);
    utimesSync(older, olderTime, olderTime);
    utimesSync(newer, newerTime, newerTime);

    const status = getBackupStatus(config, AGENT_USER, now);

    expect(status.lastMirror?.completedAt).toBe(mirror.completedAt);
    expect(status.snapshots.count).toBe(2);
    expect(status.snapshots.totalBytes).toBe(10);
    expect(status.snapshots.newest?.name).toBe("zee-2026-09-29_01-00-00-agent.tgz");
    const lines = formatStatus(status);
    expect(lines[2]).toBe("Snapshots:   2, 10 B in total");
    expect(lines[3]).toBe("Newest:      zee-2026-09-29_01-00-00-agent.tgz (1d ago)");
  });
});

describe("backup CLI formatting", () => {
  it("formats durations at a sensible unit", () => {
    expect(formatDuration(4_400)).toBe("4s");
    expect(formatDuration(5 * 60 * 1000)).toBe("5m");
    expect(formatDuration(3 * HOUR_MS)).toBe("3h");
    expect(formatDuration(50 * HOUR_MS)).toBe("2d");
  });

  it("formats sizes in binary units", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(92 * 1024 * 1024)).toBe("92.0 MB");
  });
});

describe("sycamore backup with backups off", () => {
  it("refuses with a clear message and a non-zero exit", async () => {
    // Tests run with an empty TOML, so [backup] dir is unset.
    const program = new Command();
    program.exitOverride();
    registerBackupCommands(program);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const previousExitCode = process.exitCode;
    try {
      await program.parseAsync(["node", "sycamore", "backup", "status"]);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/Backups are off/));
      expect(process.exitCode).toBe(1);
    } finally {
      errorSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });
});
