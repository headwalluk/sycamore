import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";

import { resolveBackupConfig, type ResolvedBackupConfig } from "../src/config/backup.js";
import { resolveDirectories } from "../src/directories.js";
import {
  backupFull,
  backupSnapshot,
  buildMirrorDeps,
  type MirrorDeps,
} from "../src/backup/index.js";
import { formatSnapshotTimestamp, isSnapshotName } from "../src/backup/snapshot.js";
import { PERMISSION_BITS_MASK } from "../src/constants.js";

const HOLDER = "test";
const AGENT_USER = "zee";
const DAY_MS = 24 * 60 * 60 * 1000;

function listArchive(path: string): string[] {
  return execFileSync("tar", ["-tzf", path], { encoding: "utf-8" }).split("\n").filter(Boolean);
}

describe("backup snapshots", () => {
  let home: string;
  let config: ResolvedBackupConfig;
  let deps: MirrorDeps;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sycamore-backup-snap-"));
    const dirs = resolveDirectories({}, home);
    mkdirSync(dirs.memory, { recursive: true });
    mkdirSync(dirs.data, { recursive: true });
    mkdirSync(dirs.helpers, { recursive: true });
    writeFileSync(join(dirs.memory, "core.md"), "# Core\n");
    writeFileSync(join(dirs.helpers, "tool.sh"), "#!/bin/sh\n");

    const sqlitePath = join(dirs.data, "sycamore.sqlite");
    const db = new Database(sqlitePath);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    db.close();

    const resolved = resolveBackupConfig({ dir: "~/backups", snapshot_max_days: 60 }, dirs);
    if (resolved === undefined) throw new Error("fixture: backup config did not resolve");
    config = resolved;
    deps = buildMirrorDeps({
      client: "better-sqlite3",
      connection: { filename: sqlitePath },
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("refuses to snapshot before any mirror has run", async () => {
    await expect(
      backupSnapshot(config, { agentUser: AGENT_USER, isAgentMade: false }, HOLDER),
    ).rejects.toThrow(/no mirror to snapshot yet/);
  });

  it("a full backup archives the mirror, database included, owner-only", async () => {
    const now = new Date(2026, 8, 30, 1, 2, 3);
    const result = await backupFull(
      config,
      deps,
      { agentUser: AGENT_USER, isAgentMade: false, now },
      HOLDER,
    );

    expect(result.snapshot.name).toBe("zee-2026-09-30_01-02-03.tgz");
    expect(statSync(result.snapshot.path).mode & PERMISSION_BITS_MASK).toBe(0o600);
    const members = listArchive(result.snapshot.path);
    expect(members).toContain(".sycamore/memory/core.md");
    expect(members).toContain(".sycamore/data/sycamore.sqlite");
    expect(members).toContain("helpers/tool.sh");
    expect(members.some((member) => member.endsWith("-wal"))).toBe(false);
  });

  it("marks a snapshot the agent asked for", async () => {
    const now = new Date(2026, 8, 30, 14, 0, 0);
    const result = await backupFull(
      config,
      deps,
      { agentUser: AGENT_USER, isAgentMade: true, now },
      HOLDER,
    );
    expect(result.snapshot.name).toBe("zee-2026-09-30_14-00-00-agent.tgz");
  });

  it("prunes this agent's snapshots past snapshot_max_days and leaves everything else", async () => {
    mkdirSync(config.snapshotsDir, { recursive: true });
    const now = new Date();
    const oldTime = new Date(now.getTime() - 61 * DAY_MS);
    const recentTime = new Date(now.getTime() - 59 * DAY_MS);

    const files = {
      old: "zee-2026-07-01_01-00-00.tgz",
      oldAgent: "zee-2026-07-01_02-00-00-agent.tgz",
      recent: "zee-2026-08-02_01-00-00.tgz",
      someoneElse: "robin-2026-07-01_01-00-00.tgz",
      operatorsOwn: "zee-before-upgrade.tgz",
      notes: "README.txt",
    };
    for (const name of Object.values(files)) {
      writeFileSync(join(config.snapshotsDir, name), "x");
    }
    for (const name of [
      files.old,
      files.oldAgent,
      files.someoneElse,
      files.operatorsOwn,
      files.notes,
    ]) {
      utimesSync(join(config.snapshotsDir, name), oldTime, oldTime);
    }
    utimesSync(join(config.snapshotsDir, files.recent), recentTime, recentTime);

    const result = await backupFull(
      config,
      deps,
      { agentUser: AGENT_USER, isAgentMade: false, now },
      HOLDER,
    );

    expect(result.snapshot.pruned).toBe(2);
    const remaining = readdirSync(config.snapshotsDir).sort();
    expect(remaining).toEqual(
      [
        files.notes,
        files.operatorsOwn,
        result.snapshot.name,
        files.recent,
        files.someoneElse,
      ].sort(),
    );
  });

  it("removes a partial archive left by a crashed run", async () => {
    mkdirSync(config.snapshotsDir, { recursive: true });
    const leftover = join(config.snapshotsDir, ".zee-2026-09-29_01-00-00.tgz.partial");
    writeFileSync(leftover, "half");

    await backupFull(config, deps, { agentUser: AGENT_USER, isAgentMade: false }, HOLDER);

    expect(existsSync(leftover)).toBe(false);
  });

  it("reports how old the mirror was when it was archived", async () => {
    await backupFull(config, deps, { agentUser: AGENT_USER, isAgentMade: false }, HOLDER);
    const later = new Date(Date.now() + 2 * DAY_MS);

    const result = await backupSnapshot(
      config,
      { agentUser: AGENT_USER, isAgentMade: false, now: later },
      HOLDER,
    );

    expect(result.mirrorAgeMs).toBeGreaterThan(DAY_MS);
  });
});

describe("snapshot naming", () => {
  it("formats local time as YYYY-MM-DD_HH-MM-SS", () => {
    expect(formatSnapshotTimestamp(new Date(2026, 0, 5, 7, 8, 9))).toBe("2026-01-05_07-08-09");
  });

  it("recognises this agent's finished snapshots only", () => {
    expect(isSnapshotName("zee-2026-09-30_01-00-00.tgz", "zee")).toBe(true);
    expect(isSnapshotName("zee-2026-09-30_01-00-00-agent.tgz", "zee")).toBe(true);
    expect(isSnapshotName(".zee-2026-09-30_01-00-00.tgz.partial", "zee")).toBe(false);
    expect(isSnapshotName("robin-2026-09-30_01-00-00.tgz", "zee")).toBe(false);
    expect(isSnapshotName("zee-before-upgrade.tgz", "zee")).toBe(false);
    expect(isSnapshotName("zee-2026-09-30_01-00-00-before-upgrade.tgz", "zee")).toBe(false);
    expect(isSnapshotName("zee-two-2026-09-30_01-00-00.tgz", "zee")).toBe(false);
  });
});
