import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";

import { resolveBackupConfig, type ResolvedBackupConfig } from "../src/config/backup.js";
import { resolveDirectories, type SycamoreDirectories } from "../src/directories.js";
import { backupMirror, buildMirrorDeps, type MirrorDeps } from "../src/backup/index.js";
import { buildFilterArgs } from "../src/backup/rsync.js";
import { acquireProcessLock } from "../src/lib/process-lock.js";
import { PERMISSION_BITS_MASK } from "../src/constants.js";

const HOLDER = "test";

interface Fixture {
  home: string;
  dirs: SycamoreDirectories;
  config: ResolvedBackupConfig;
  deps: MirrorDeps;
  sqlitePath: string;
}

function writeFile(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function countRows(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM turns").get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

describe("backupMirror", () => {
  let fixture: Fixture;
  let writer: Database.Database;

  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), "sycamore-backup-home-"));
    const dirs = resolveDirectories({}, home);
    const sqlitePath = join(dirs.data, "sycamore.sqlite");

    writeFile(join(dirs.memory, "core.md"), "# Core\n");
    writeFile(join(dirs.sycamore, "sycamore.toml"), "[backup]\n");
    writeFile(join(dirs.helpers, "tool.sh"), "#!/bin/sh\necho hi\n");
    writeFile(join(dirs.projects, "site", "index.html"), "<p>hi</p>\n");
    writeFile(join(dirs.projects, "site", "node_modules", "dep", "index.js"), "junk\n");

    // A live WAL database with automatic checkpoints off, so committed rows
    // stay in sycamore.sqlite-wal: exactly what a plain file copy loses.
    mkdirSync(dirs.data, { recursive: true });
    writer = new Database(sqlitePath);
    writer.pragma("journal_mode = WAL");
    writer.pragma("wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE turns (id INTEGER PRIMARY KEY, body TEXT)");
    const insert = writer.prepare("INSERT INTO turns (body) VALUES (?)");
    for (let i = 0; i < 50; i++) insert.run(`turn ${i}`);

    const config = resolveBackupConfig({ dir: "~/backups" }, dirs);
    if (config === undefined) throw new Error("fixture: backup config did not resolve");
    const deps = buildMirrorDeps({
      client: "better-sqlite3",
      connection: { filename: sqlitePath },
    });
    fixture = { home, dirs, config, deps, sqlitePath };
  });

  afterEach(() => {
    writer.close();
    rmSync(fixture.home, { recursive: true, force: true });
  });

  it("copies a live WAL database with every committed row, and no WAL files", async () => {
    const walPath = `${fixture.sqlitePath}-wal`;
    expect(statSync(walPath).size).toBeGreaterThan(0);

    const result = await backupMirror(fixture.config, fixture.deps, HOLDER);

    const copyPath = join(fixture.config.mirrorDir, ".sycamore", "data", "sycamore.sqlite");
    expect(result.database.destination).toBe(copyPath);
    expect(countRows(copyPath)).toBe(50);
    expect(existsSync(`${copyPath}-wal`)).toBe(false);
    expect(existsSync(`${copyPath}-shm`)).toBe(false);
    expect(existsSync(`${copyPath}.partial`)).toBe(false);
  });

  it("gets a consistent copy while the database is being written to", async () => {
    const insert = writer.prepare("INSERT INTO turns (body) VALUES (?)");
    let isWriting = true;
    const writeLoop = (async (): Promise<void> => {
      while (isWriting) {
        insert.run("concurrent");
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();

    await backupMirror(fixture.config, fixture.deps, HOLDER);
    isWriting = false;
    await writeLoop;

    const copyPath = join(fixture.config.mirrorDir, ".sycamore", "data", "sycamore.sqlite");
    const copied = countRows(copyPath);
    expect(copied).toBeGreaterThanOrEqual(50);
    expect(copied).toBeLessThanOrEqual(countRows(fixture.sqlitePath));
  });

  it("mirrors each source by home-relative path and leaves out excluded junk", async () => {
    const result = await backupMirror(fixture.config, fixture.deps, HOLDER);

    const mirror = fixture.config.mirrorDir;
    expect(readFileSync(join(mirror, ".sycamore", "memory", "core.md"), "utf-8")).toBe("# Core\n");
    expect(existsSync(join(mirror, "helpers", "tool.sh"))).toBe(true);
    expect(existsSync(join(mirror, "Projects", "site", "index.html"))).toBe(true);
    expect(existsSync(join(mirror, "Projects", "site", "node_modules"))).toBe(false);
    expect(result.sources.map((source) => source.mirrorName)).toEqual([
      ".sycamore",
      "helpers",
      "Projects",
    ]);
  });

  it("propagates deletions but keeps its own database copy on the next run", async () => {
    await backupMirror(fixture.config, fixture.deps, HOLDER);
    rmSync(join(fixture.dirs.helpers, "tool.sh"));
    // A stray WAL file in the mirror (from someone opening the copy) must go.
    const copyPath = join(fixture.config.mirrorDir, ".sycamore", "data", "sycamore.sqlite");
    writeFileSync(`${copyPath}-wal`, "stale");

    await backupMirror(fixture.config, fixture.deps, HOLDER);

    expect(existsSync(join(fixture.config.mirrorDir, "helpers", "tool.sh"))).toBe(false);
    expect(countRows(copyPath)).toBe(50);
    expect(existsSync(`${copyPath}-wal`)).toBe(false);
  });

  it("never copies the dream lockfile, which it holds itself while mirroring", async () => {
    const mirroredLock = join(fixture.config.mirrorDir, ".sycamore", "data", "dream.lock");
    // A lockfile already in the mirror (from a backup taken before this rule) must go.
    writeFile(mirroredLock, "stale");

    await backupMirror(fixture.config, fixture.deps, HOLDER);

    expect(existsSync(mirroredLock)).toBe(false);
    expect(existsSync(fixture.config.memoryLockPath)).toBe(false);
  });

  it("never copies the attachment store (M59)", async () => {
    writeFile(join(fixture.dirs.data, "attachments", "conv-1", "robot.png"), "png");
    const mirroredStore = join(fixture.config.mirrorDir, ".sycamore", "data", "attachments");
    // A store already in the mirror (from a backup taken before this rule) must go.
    writeFile(join(mirroredStore, "conv-0", "old.png"), "stale");

    await backupMirror(fixture.config, fixture.deps, HOLDER);

    expect(existsSync(mirroredStore)).toBe(false);
    expect(existsSync(join(fixture.dirs.data, "attachments", "conv-1", "robot.png"))).toBe(true);
  });

  it("skips the dream lockfile even when [backup] excludes replaces the defaults", async () => {
    const config = resolveBackupConfig({ dir: "~/backups", excludes: ["*.log"] }, fixture.dirs);
    if (config === undefined) throw new Error("backup config did not resolve");

    await backupMirror(config, fixture.deps, HOLDER);

    const mirroredLock = join(config.mirrorDir, ".sycamore", "data", "dream.lock");
    expect(existsSync(mirroredLock)).toBe(false);
    expect(existsSync(join(config.mirrorDir, ".sycamore", "memory", "core.md"))).toBe(true);
  });

  it("skips a backed-up directory that does not exist yet", async () => {
    rmSync(fixture.dirs.projects, { recursive: true, force: true });

    const result = await backupMirror(fixture.config, fixture.deps, HOLDER);

    expect(result.skipped).toEqual(["Projects"]);
    expect(result.sources.map((source) => source.mirrorName)).toEqual([".sycamore", "helpers"]);
  });

  it("creates the backups dir owner-only and records when the mirror finished", async () => {
    const result = await backupMirror(fixture.config, fixture.deps, HOLDER);

    expect(statSync(fixture.config.dir).mode & PERMISSION_BITS_MASK).toBe(0o700);
    const record = JSON.parse(
      readFileSync(join(fixture.config.dir, ".last-mirror.json"), "utf-8"),
    ) as { completedAt: string };
    expect(record.completedAt).toBe(result.completedAt);
  });

  it("tightens an existing backups dir that is readable by others", async () => {
    mkdirSync(fixture.config.dir, { recursive: true });
    chmodSync(fixture.config.dir, 0o755);

    await backupMirror(fixture.config, fixture.deps, HOLDER);

    expect(statSync(fixture.config.dir).mode & PERMISSION_BITS_MASK).toBe(0o700);
  });

  it("refuses to run while another backup holds the lock", async () => {
    mkdirSync(fixture.config.dir, { recursive: true });
    const release = await acquireProcessLock(fixture.config.lockPath, { holder: "other" });
    try {
      await expect(backupMirror(fixture.config, fixture.deps, HOLDER)).rejects.toThrow(
        /another backup is already running/,
      );
    } finally {
      release?.();
    }
  });

  it("does not mirror the Sycamore directory while a dream holds the memory lock", async () => {
    const release = await acquireProcessLock(fixture.config.memoryLockPath, { holder: "dream" });
    try {
      const deps = { ...fixture.deps, memoryLockWaitMs: 50, memoryLockStaleMs: 60_000 };
      await expect(backupMirror(fixture.config, deps, HOLDER)).rejects.toThrow(
        /held the memory lock for too long/,
      );
      expect(existsSync(join(fixture.config.mirrorDir, ".sycamore", "memory"))).toBe(false);
    } finally {
      release?.();
    }
  });

  it("releases the backup lock after a failed run", async () => {
    const deps = { ...fixture.deps, database: { client: "pg" as const } };
    await expect(backupMirror(fixture.config, deps, HOLDER)).rejects.toThrow(
      /supports SQLite only/,
    );
    expect(existsSync(fixture.config.lockPath)).toBe(false);
  });

  it("refuses a database outside every backed-up directory", async () => {
    const outside = join(fixture.home, "elsewhere", "db.sqlite");
    const deps = {
      ...fixture.deps,
      database: { client: "better-sqlite3" as const, sqlitePath: outside },
    };
    await expect(backupMirror(fixture.config, deps, HOLDER)).rejects.toThrow(
      /not inside any backed-up directory/,
    );
  });
});

describe("buildFilterArgs", () => {
  it("protects the database copy and skips its WAL files before the ordinary excludes", () => {
    expect(
      buildFilterArgs({
        excludes: ["node_modules"],
        protectedPaths: ["data/sycamore.sqlite"],
        skippedPaths: ["data/sycamore.sqlite-wal"],
      }),
    ).toEqual([
      "--filter=P /data/sycamore.sqlite",
      "--filter=- /data/sycamore.sqlite",
      "--filter=- /data/sycamore.sqlite-wal",
      "--exclude=node_modules",
    ]);
  });
});
