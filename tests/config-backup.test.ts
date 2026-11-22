import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseTomlConfig } from "../src/config/toml.js";
import {
  assertRsyncAvailable,
  findExecutable,
  isPathInside,
  resolveBackupConfig,
} from "../src/config/backup.js";
import { resolveDirectories } from "../src/directories.js";
import { BACKUP_DEFAULTS } from "../src/constants.js";

describe("parseTomlConfig — [backup] (M52)", () => {
  it("leaves backup empty when the section is absent", () => {
    expect(parseTomlConfig("").backup).toEqual({});
  });

  it("parses dir, extra_dirs, excludes and snapshot_max_days", () => {
    const toml = [
      "[backup]",
      'dir = "~/backups"',
      'extra_dirs = ["~/Notes", "~/scripts"]',
      'excludes = ["node_modules"]',
      "snapshot_max_days = 30",
    ].join("\n");
    expect(parseTomlConfig(toml).backup).toEqual({
      dir: "~/backups",
      extra_dirs: ["~/Notes", "~/scripts"],
      excludes: ["node_modules"],
      snapshot_max_days: 30,
    });
  });

  it("rejects an empty dir", () => {
    expect(() => parseTomlConfig('[backup]\ndir = ""\n')).toThrow(/dir must be a non-empty string/);
  });

  it("rejects extra_dirs that is not a list of strings", () => {
    expect(() => parseTomlConfig('[backup]\nextra_dirs = "~/Notes"\n')).toThrow(
      /extra_dirs must be an array of non-empty strings/,
    );
    expect(() => parseTomlConfig('[backup]\nextra_dirs = ["~/Notes", ""]\n')).toThrow(
      /extra_dirs must be an array of non-empty strings/,
    );
  });

  it("rejects a snapshot_max_days that is not a positive integer", () => {
    expect(() => parseTomlConfig("[backup]\nsnapshot_max_days = 0\n")).toThrow(
      /snapshot_max_days must be a positive integer/,
    );
    expect(() => parseTomlConfig("[backup]\nsnapshot_max_days = 1.5\n")).toThrow(
      /snapshot_max_days must be a positive integer/,
    );
  });

  it("accepts the backup housekeeping target when [backup] dir is set", () => {
    const toml = '[housekeeping]\ntargets = ["backup"]\n\n[backup]\ndir = "~/backups"\n';
    expect(parseTomlConfig(toml).housekeeping.targets).toEqual(["backup"]);
  });

  it("refuses the backup housekeeping target when [backup] dir is not set", () => {
    const toml = '[housekeeping]\ntargets = ["bios", "backup"]\n';
    expect(() => parseTomlConfig(toml)).toThrow(/targets includes "backup" but \[backup\] dir/);
  });
});

describe("isPathInside", () => {
  it("treats a path as inside itself and its ancestors, but not its siblings", () => {
    expect(isPathInside("/home/a/.sycamore", "/home/a/.sycamore")).toBe(true);
    expect(isPathInside("/home/a/.sycamore/data", "/home/a")).toBe(true);
    expect(isPathInside("/home/a/.sycamore-old", "/home/a/.sycamore")).toBe(false);
    expect(isPathInside("/home/a", "/home/a/.sycamore")).toBe(false);
  });
});

describe("resolveBackupConfig", () => {
  const home = "/home/agent";
  const dirs = resolveDirectories({}, home);

  it("returns undefined when [backup] dir is not set", () => {
    expect(resolveBackupConfig({}, dirs)).toBeUndefined();
  });

  it("resolves the layout and the default sources, excludes and retention", () => {
    const resolved = resolveBackupConfig({ dir: "~/backups" }, dirs);
    expect(resolved).toBeDefined();
    if (resolved === undefined) return;

    expect(resolved.dir).toBe("/home/agent/backups");
    expect(resolved.mirrorDir).toBe("/home/agent/backups/mirror");
    expect(resolved.snapshotsDir).toBe("/home/agent/backups/snapshots");
    expect(resolved.restoresDir).toBe("/home/agent/backups/restores");
    expect(resolved.lockPath).toBe("/home/agent/backups/.backup.lock");
    // memory, data, handlers and the address book sit inside ~/.sycamore, so
    // they collapse into it.
    expect(resolved.sources).toEqual([
      { path: "/home/agent/.sycamore", mirrorName: ".sycamore" },
      { path: "/home/agent/helpers", mirrorName: "helpers" },
      { path: "/home/agent/Projects", mirrorName: "Projects" },
    ]);
    expect(resolved.excludes).toEqual([...BACKUP_DEFAULTS.EXCLUDES]);
    expect(resolved.snapshotMaxDays).toBe(BACKUP_DEFAULTS.SNAPSHOT_MAX_DAYS);
  });

  it("adds extra_dirs and keeps a directory moved out of the Sycamore root", () => {
    const movedData = resolveDirectories({ data: "~/sycamore-data" }, home);
    const resolved = resolveBackupConfig(
      { dir: "~/backups", extra_dirs: ["~/Notes", "~/Projects/sub"] },
      movedData,
    );
    const mirrorNames = resolved?.sources.map((source) => source.mirrorName);
    // ~/Projects/sub is already covered by ~/Projects, so it isn't listed twice.
    expect(mirrorNames).toEqual([".sycamore", "sycamore-data", "helpers", "Projects", "Notes"]);
  });

  it("uses the operator's excludes in place of the defaults", () => {
    const resolved = resolveBackupConfig({ dir: "~/backups", excludes: ["*.log"] }, dirs);
    expect(resolved?.excludes).toEqual(["*.log"]);
  });

  it("refuses a backups dir inside a backed-up directory", () => {
    expect(() => resolveBackupConfig({ dir: "~/Projects/backups" }, dirs)).toThrow(
      /would copy itself on every run/,
    );
  });

  it("refuses an extra dir inside the backups dir", () => {
    expect(() =>
      resolveBackupConfig({ dir: "~/backups", extra_dirs: ["~/backups/keep"] }, dirs),
    ).toThrow(/is inside the backups dir/);
  });

  it("refuses a backed-up directory outside the home directory", () => {
    expect(() =>
      resolveBackupConfig({ dir: "~/backups", extra_dirs: ["/srv/shared"] }, dirs),
    ).toThrow(/must be inside \/home\/agent/);
  });

  it("refuses backing up the whole home directory", () => {
    expect(() => resolveBackupConfig({ dir: "/var/backups", extra_dirs: ["~"] }, dirs)).toThrow(
      /must be inside/,
    );
  });
});

describe("rsync availability", () => {
  let binDir: string;

  beforeEach(() => {
    binDir = mkdtempSync(join(tmpdir(), "sycamore-backup-path-"));
  });

  afterEach(() => {
    rmSync(binDir, { recursive: true, force: true });
  });

  it("finds an executable on the search path", () => {
    const rsyncPath = join(binDir, "rsync");
    writeFileSync(rsyncPath, "#!/bin/sh\n");
    chmodSync(rsyncPath, 0o755);
    expect(findExecutable("rsync", `/nonexistent:${binDir}`)).toBe(rsyncPath);
    expect(() => assertRsyncAvailable(binDir)).not.toThrow();
  });

  it("ignores a file that is not executable", () => {
    writeFileSync(join(binDir, "rsync"), "#!/bin/sh\n");
    chmodSync(join(binDir, "rsync"), 0o644);
    expect(findExecutable("rsync", binDir)).toBeUndefined();
  });

  it("refuses to start when rsync is missing", () => {
    const emptyDir = join(binDir, "empty");
    mkdirSync(emptyDir);
    expect(() => assertRsyncAvailable(emptyDir)).toThrow(/rsync was not found on PATH/);
  });
});
