import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";

import { resolveBackupConfig, type ResolvedBackupConfig } from "../src/config/backup.js";
import { resolveDirectories } from "../src/directories.js";
import { buildMirrorDeps, type MirrorDeps } from "../src/backup/index.js";
import { describeBackupTarget, runBackupTarget } from "../src/backup/housekeeping.js";

const AGENT_USER = "zee";

describe("the backup housekeeping target", () => {
  let home: string;
  let config: ResolvedBackupConfig;
  let deps: MirrorDeps;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sycamore-backup-hk-"));
    const dirs = resolveDirectories({}, home);
    mkdirSync(dirs.data, { recursive: true });
    const sqlitePath = join(dirs.data, "sycamore.sqlite");
    const db = new Database(sqlitePath);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    db.close();
    const resolved = resolveBackupConfig({ dir: "~/backups" }, dirs);
    if (resolved === undefined) throw new Error("fixture: backup config did not resolve");
    config = resolved;
    deps = buildMirrorDeps({ client: "better-sqlite3", connection: { filename: sqlitePath } });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("runs a full backup and summarises it", async () => {
    const summary = await runBackupTarget(config, deps, AGENT_USER);

    expect(summary).toMatch(/^backup: mirrored 1 dir\(s\) and created zee-.*\.tgz$/);
    expect(existsSync(config.snapshotsDir)).toBe(true);
  });

  it("previews without writing anything", () => {
    const line = describeBackupTarget(config, AGENT_USER);

    expect(line).toBe(
      `backup: would run a full backup into ${config.dir} (no mirror yet, 0 snapshot(s))`,
    );
    expect(existsSync(config.dir)).toBe(false);
  });

  it("refuses when [backup] dir is not set", async () => {
    await expect(runBackupTarget(undefined, deps, AGENT_USER)).rejects.toThrow(
      /needs \[backup\] dir/,
    );
    expect(() => describeBackupTarget(undefined, AGENT_USER)).toThrow(/needs \[backup\] dir/);
  });
});
