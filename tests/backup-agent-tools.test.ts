import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";

import { resolveBackupConfig, type ResolvedBackupConfig } from "../src/config/backup.js";
import { resolveDirectories, type SycamoreDirectories } from "../src/directories.js";
import { backupMirror, buildMirrorDeps, type MirrorDeps } from "../src/backup/index.js";
import {
  BackupAccessError,
  buildMatcher,
  createBackupForAgent,
  restoreFromMirror,
  searchMirror,
  workspaceTrees,
} from "../src/backup/agent-access.js";
import { acquireProcessLock } from "../src/lib/process-lock.js";
import { createBackupSearchTool } from "../src/tools/backup-search/tool.js";
import { createBackupRestoreTool } from "../src/tools/backup-restore/tool.js";
import { createBackupCreateTool } from "../src/tools/backup-create/tool.js";
import type { ToolContext } from "../src/tools/types.js";

const AGENT_USER = "zee";
const CONTEXT: ToolContext = { env: "test", flow: "conversation" };

interface Fixture {
  home: string;
  dirs: SycamoreDirectories;
  config: ResolvedBackupConfig;
  deps: MirrorDeps;
  sqlitePath: string;
  helperPath: string;
}

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

async function expectRefusal(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toSatisfy(
    (err: unknown) => err instanceof BackupAccessError && err.code === code,
  );
}

describe("the agent's backup access", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), "sycamore-backup-agent-"));
    const dirs = resolveDirectories({}, home);
    const sqlitePath = join(dirs.data, "sycamore.sqlite");
    const helperPath = join(dirs.helpers, "socials", "socials.py");

    write(join(dirs.memory, "core.md"), "# Core\n");
    write(join(dirs.sycamore, "sycamore.toml"), "secret = true\n");
    write(helperPath, "print('good')\n");
    write(join(dirs.projects, "site", "index.html"), "<p>hi</p>\n");
    mkdirSync(dirs.data, { recursive: true });
    const db = new Database(sqlitePath);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    db.close();

    const config = resolveBackupConfig({ dir: "~/backups" }, dirs);
    if (config === undefined) throw new Error("fixture: backup config did not resolve");
    const deps = buildMirrorDeps({
      client: "better-sqlite3",
      connection: { filename: sqlitePath },
    });
    await backupMirror(config, deps, "test");
    fixture = { home, dirs, config, deps, sqlitePath, helperPath };
  });

  afterEach(() => {
    rmSync(fixture.home, { recursive: true, force: true });
  });

  describe("workspaceTrees", () => {
    it("is the helpers and projects, never the Sycamore directory", () => {
      expect(workspaceTrees(fixture.config).map((tree) => tree.mirrorName)).toEqual([
        "helpers",
        "Projects",
      ]);
    });
  });

  describe("searchMirror", () => {
    const options = (): { sqlitePath: string } => ({ sqlitePath: fixture.sqlitePath });

    it("finds a backed-up file and says it matches the live one", () => {
      const result = searchMirror(fixture.config, "socials", options());
      expect(result.mirrorCompletedAt).toBeDefined();
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]).toMatchObject({
        path: "helpers/socials/socials.py",
        live: "identical",
      });
    });

    it("reports a live file that has changed or gone since the mirror", () => {
      writeFileSync(fixture.helperPath, "print('broken, and longer')\n");
      expect(searchMirror(fixture.config, "socials.py", options()).matches[0].live).toBe(
        "different",
      );
      rmSync(fixture.helperPath);
      expect(searchMirror(fixture.config, "socials.py", options()).matches[0].live).toBe("missing");
    });

    it("never shows files from the Sycamore directory", () => {
      expect(searchMirror(fixture.config, "core.md", options()).matches).toEqual([]);
      expect(searchMirror(fixture.config, "sycamore", options()).matches).toEqual([]);
      expect(searchMirror(fixture.config, "**", options()).matches.map((m) => m.path)).toEqual([
        "helpers/socials/socials.py",
        "Projects/site/index.html",
      ]);
    });

    it("refuses an empty query", () => {
      expect(() => searchMirror(fixture.config, "  ", options())).toThrow(BackupAccessError);
    });

    it("stops at the result limit and says so", async () => {
      for (let i = 0; i < 60; i++) {
        write(join(fixture.dirs.projects, "many", `file-${i}.txt`), "x");
      }
      await backupMirror(fixture.config, fixture.deps, "test");
      const result = searchMirror(fixture.config, "many/", options());
      expect(result.matches).toHaveLength(50);
      expect(result.isTruncated).toBe(true);
    });
  });

  describe("buildMatcher", () => {
    it("treats a plain query as a case-insensitive substring", () => {
      expect(buildMatcher("Socials")("helpers/socials/socials.py")).toBe(true);
    });

    it("matches a name glob in any directory and a path glob from the top", () => {
      expect(buildMatcher("*.py")("helpers/socials/socials.py")).toBe(true);
      expect(buildMatcher("*.py")("helpers/socials/readme.md")).toBe(false);
      expect(buildMatcher("helpers/**/socials.py")("helpers/socials/socials.py")).toBe(true);
      expect(buildMatcher("helpers/*.py")("helpers/socials/socials.py")).toBe(false);
      expect(buildMatcher("~/helpers/socials/socials.p?")("helpers/socials/socials.py")).toBe(true);
    });
  });

  describe("restoreFromMirror", () => {
    const options = (): { sqlitePath: string } => ({ sqlitePath: fixture.sqlitePath });

    it("puts back a broken file and keeps the broken one under restores/", async () => {
      writeFileSync(fixture.helperPath, "print('broken')\n");

      const result = await restoreFromMirror(fixture.config, "~/helpers/socials/socials.py", {
        ...options(),
        now: new Date("2026-09-30T12:00:00.000Z"),
      });

      expect(readFileSync(fixture.helperPath, "utf-8")).toBe("print('good')\n");
      expect(result.savedCurrentTo).toBe(
        join(fixture.config.restoresDir, "2026-09-30T12-00-00-000Z", "helpers/socials/socials.py"),
      );
      expect(readFileSync(result.savedCurrentTo ?? "", "utf-8")).toBe("print('broken')\n");
      expect(searchMirror(fixture.config, "socials.py", options()).matches[0].live).toBe(
        "identical",
      );
    });

    it("recreates a deleted file, and its deleted directory", async () => {
      rmSync(join(fixture.dirs.helpers, "socials"), { recursive: true });

      const result = await restoreFromMirror(fixture.config, fixture.helperPath, options());

      expect(readFileSync(fixture.helperPath, "utf-8")).toBe("print('good')\n");
      expect(result.savedCurrentTo).toBeUndefined();
    });

    it("restores a file changed to the same size with its old modification time", async () => {
      // rsync's quick check (size and mtime) can't see this change; a restore must.
      const { atime, mtime } = statSync(fixture.helperPath);
      writeFileSync(fixture.helperPath, "print('evil')\n");
      utimesSync(fixture.helperPath, atime, mtime);
      expect(searchMirror(fixture.config, "socials.py", options()).matches[0].live).toBe(
        "different",
      );

      const result = await restoreFromMirror(fixture.config, fixture.helperPath, options());

      expect(result.wasAlreadyIdentical).toBe(false);
      expect(readFileSync(fixture.helperPath, "utf-8")).toBe("print('good')\n");
    });

    it("changes nothing when the live file already matches", async () => {
      const result = await restoreFromMirror(fixture.config, fixture.helperPath, options());
      expect(result.wasAlreadyIdentical).toBe(true);
      expect(existsSync(fixture.config.restoresDir)).toBe(false);
    });

    it("refuses Sycamore's own files, the database and a path that climbs into them", async () => {
      for (const path of [
        "~/.sycamore/sycamore.toml",
        "~/.sycamore/memory/core.md",
        "~/helpers/../.sycamore/sycamore.toml",
        fixture.sqlitePath,
      ]) {
        await expectRefusal(restoreFromMirror(fixture.config, path, options()), "not_allowed");
      }
    });

    it("refuses a relative path", async () => {
      await expectRefusal(
        restoreFromMirror(fixture.config, "helpers/socials/socials.py", options()),
        "bad_path",
      );
    });

    it("refuses a file that isn't in the mirror", async () => {
      await expectRefusal(
        restoreFromMirror(fixture.config, "~/helpers/nope.sh", options()),
        "not_in_backup",
      );
    });

    it("won't write through a live symlink", async () => {
      rmSync(fixture.helperPath);
      symlinkSync(join(fixture.dirs.sycamore, "sycamore.toml"), fixture.helperPath);

      await expectRefusal(
        restoreFromMirror(fixture.config, fixture.helperPath, options()),
        "not_a_file",
      );
      expect(readFileSync(join(fixture.dirs.sycamore, "sycamore.toml"), "utf-8")).toBe(
        "secret = true\n",
      );
    });

    it("won't follow a symlinked directory in the mirror out of the tree", async () => {
      symlinkSync(fixture.dirs.sycamore, join(fixture.dirs.helpers, "escape"));
      await backupMirror(fixture.config, fixture.deps, "test");

      await expectRefusal(
        restoreFromMirror(fixture.config, "~/helpers/escape/sycamore.toml", options()),
        "not_allowed",
      );
    });

    it("waits its turn: refuses while a backup is running", async () => {
      const release = await acquireProcessLock(fixture.config.lockPath, { holder: "cli" });
      try {
        writeFileSync(fixture.helperPath, "print('broken')\n");
        await expectRefusal(
          restoreFromMirror(fixture.config, fixture.helperPath, options()),
          "backup_running",
        );
      } finally {
        release?.();
      }
    });
  });

  describe("createBackupForAgent", () => {
    it("refreshes the mirror by default", async () => {
      write(join(fixture.dirs.helpers, "new.sh"), "echo new\n");

      const result = await createBackupForAgent(fixture.config, fixture.deps, {
        mode: "mirror",
        isRepeatRequested: false,
        agentUser: AGENT_USER,
      });

      expect(result.snapshotName).toBeUndefined();
      expect(existsSync(join(fixture.config.mirrorDir, "helpers", "new.sh"))).toBe(true);
      expect(existsSync(fixture.config.snapshotsDir)).toBe(false);
    });

    it("makes a marked snapshot for a full backup, and refuses another within the hour", async () => {
      const first = await createBackupForAgent(fixture.config, fixture.deps, {
        mode: "full",
        isRepeatRequested: false,
        agentUser: AGENT_USER,
      });
      expect(first.snapshotName).toMatch(/^zee-.*-agent\.tgz$/);

      await expectRefusal(
        createBackupForAgent(fixture.config, fixture.deps, {
          mode: "full",
          isRepeatRequested: false,
          agentUser: AGENT_USER,
          now: new Date(Date.now() + 1000),
        }),
        "recent_snapshot",
      );

      const again = await createBackupForAgent(fixture.config, fixture.deps, {
        mode: "full",
        isRepeatRequested: true,
        agentUser: AGENT_USER,
        now: new Date(Date.now() + 2000),
      });
      expect(again.snapshotName).not.toBe(first.snapshotName);
      expect(readdirSync(fixture.config.snapshotsDir)).toHaveLength(2);
    });
  });

  describe("the tools", () => {
    const toolDeps = (): Parameters<typeof createBackupSearchTool>[0] => ({
      config: fixture.config,
      mirrorDeps: fixture.deps,
      agentUser: AGENT_USER,
    });

    it("backup_search returns readable lines", async () => {
      const result = await createBackupSearchTool(toolDeps()).handler(
        { query: "socials" },
        CONTEXT,
      );
      expect(result.success).toBe(true);
      expect(result.content).toContain("~/helpers/socials/socials.py");
      expect(result.content).toContain("same as live");
    });

    it("backup_restore turns a refusal into a tool error rather than throwing", async () => {
      const result = await createBackupRestoreTool(toolDeps()).handler(
        { path: "~/.sycamore/sycamore.toml" },
        CONTEXT,
      );
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("not_allowed");
    });

    it("backup_restore says where the replaced file went", async () => {
      writeFileSync(fixture.helperPath, "print('broken')\n");
      const result = await createBackupRestoreTool(toolDeps()).handler(
        { path: fixture.helperPath },
        CONTEXT,
      );
      expect(result.success).toBe(true);
      expect(result.content).toMatch(/The file it replaced was saved to .*restores/);
    });

    it("backup_create mirrors when no mode is given", async () => {
      const result = await createBackupCreateTool(toolDeps()).handler({}, CONTEXT);
      expect(result.success).toBe(true);
      expect(result.content).toMatch(/^Mirror updated in \d+s\.$/);
    });
  });
});
