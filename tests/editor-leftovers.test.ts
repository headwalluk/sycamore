import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTomlConfig } from "../src/config/toml.js";
import { resolveDirectories, type SycamoreDirectories } from "../src/directories.js";
import { tempfileResults } from "../src/doctor/checks/tempfiles.js";
import {
  editorLeftoverRoots,
  findEditorLeftovers,
  leftoverOriginal,
  type EditorLeftover,
} from "../src/lib/editor-leftovers.js";
import { pruneEditorLeftovers } from "../src/lib/prune-editor-leftovers.js";

const TWO_DAYS_AGO_SECONDS = Date.now() / 1000 - 48 * 3600;

let home: string;
let dirs: SycamoreDirectories;

function file(path: string, options: { mode?: number; old?: boolean } = {}): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x");
  if (options.mode !== undefined) chmodSync(path, options.mode);
  if (options.old) utimesSync(path, TWO_DAYS_AGO_SECONDS, TWO_DAYS_AGO_SECONDS);
  return path;
}

function leftover(path: string, original: string, mode: number): EditorLeftover {
  return { path, original, mode, size: 1, mtimeMs: 0 };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sycamore-editor-leftovers-"));
  dirs = resolveDirectories({}, home);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("leftoverOriginal", () => {
  it("recognises backups, numbered backups and auto-saves, and nothing else", () => {
    expect(leftoverOriginal("sycamore.toml~")).toBe("sycamore.toml");
    expect(leftoverOriginal("SOUL.md.~3~")).toBe("SOUL.md");
    expect(leftoverOriginal("#core.md#")).toBe("core.md");
    expect(leftoverOriginal("core.md")).toBeNull();
    expect(leftoverOriginal("~")).toBeNull();
    expect(leftoverOriginal("#")).toBeNull();
    expect(leftoverOriginal(".#core.md")).toBeNull();
  });
});

describe("findEditorLeftovers", () => {
  it("finds them in the agent's trees but not in data, .git or the rest of home", () => {
    const toml = file(join(dirs.sycamore, "sycamore.toml~"), { mode: 0o600 });
    const autoSave = file(join(dirs.memory, "#core.md#"));
    const helperBackup = file(join(dirs.helpers, "socials", "README.md~"));
    file(join(dirs.data, "uploads", "report.txt~"));
    file(join(dirs.helpers, "socials", ".git", "COMMIT_EDITMSG~"));
    file(join(home, "Projects", "site", "index.html~"));
    file(join(dirs.sycamore, "SOUL.md"));

    const found = findEditorLeftovers(editorLeftoverRoots(dirs), [dirs.data]);
    expect(found.map((entry) => entry.path).sort()).toEqual([autoSave, helperBackup, toml].sort());
    expect(found.find((entry) => entry.path === toml)?.mode).toBe(0o600);
  });

  it("never follows a symlink, to a file or a directory", () => {
    const outside = mkdtempSync(join(tmpdir(), "sycamore-editor-outside-"));
    try {
      file(join(outside, "notes.md~"));
      mkdirSync(dirs.sycamore, { recursive: true });
      symlinkSync(outside, join(dirs.sycamore, "elsewhere"));
      symlinkSync(join(outside, "notes.md~"), join(dirs.sycamore, "linked.md~"));
      expect(findEditorLeftovers(editorLeftoverRoots(dirs), [dirs.data])).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("treats a missing root as empty", () => {
    expect(findEditorLeftovers([join(home, "nowhere")], [])).toEqual([]);
  });
});

describe("pruneEditorLeftovers", () => {
  it("deletes old ones, keeps recent ones, and changes nothing on a dry run", async () => {
    const old = file(join(dirs.sycamore, "SOUL.md~"), { old: true });
    const recent = file(join(dirs.memory, "core.md~"));

    const preview = await pruneEditorLeftovers(dirs, { retentionHours: 24, dryRun: true });
    expect(preview.eligible.map((entry) => entry.path)).toEqual([old]);
    expect(preview.tooRecent).toBe(1);
    expect(preview.removed).toBe(0);
    expect(existsSync(old)).toBe(true);

    const result = await pruneEditorLeftovers(dirs, { retentionHours: 24, dryRun: false });
    expect(result.removed).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });
});

describe("doctor's editor leftovers check", () => {
  const off = { isTargetActive: false, retentionHours: 24, home: "/h" };

  it("passes when there are none", () => {
    expect(tempfileResults([], off)).toEqual([
      { status: "ok", message: "no editor backup files in the agent's directories" },
    ]);
  });

  it("is an error when a copy of the config can be read by others", () => {
    const results = tempfileResults(
      [leftover("/h/.sycamore/sycamore.toml~", "sycamore.toml", 0o644)],
      off,
    );
    expect(results[0]?.status).toBe("error");
    expect(results[0]?.message).toMatch(
      /^~\/\.sycamore\/sycamore\.toml~ is mode 0644: it's a copy/,
    );
    expect(results[0]?.fix).toBe("rm /h/.sycamore/sycamore.toml~");
  });

  it("warns when the tempfiles target is off, with a quoted rm and the setting", () => {
    const results = tempfileResults(
      [
        leftover("/h/.sycamore/sycamore.toml~", "sycamore.toml", 0o600),
        leftover("/h/.sycamore/memory/#core.md#", "core.md", 0o664),
      ],
      off,
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("warn");
    expect(results[0]?.message).toMatch(/^2 editor backup file\(s\), and housekeeping's tempfiles/);
    expect(results[0]?.fix).toBe(
      `rm /h/.sycamore/sycamore.toml~ '/h/.sycamore/memory/#core.md#'; add "tempfiles" to [housekeeping] targets to clear them every night`,
    );
  });

  it("is only information when housekeeping clears them", () => {
    const results = tempfileResults([leftover("/h/.sycamore/SOUL.md~", "SOUL.md", 0o664)], {
      isTargetActive: true,
      retentionHours: 24,
      home: "/h",
    });
    expect(results).toEqual([
      {
        status: "info",
        message:
          "1 editor backup file(s), which housekeeping clears once they're 24 hours old: ~/.sycamore/SOUL.md~",
      },
    ]);
  });
});

describe("parseTomlConfig — [housekeeping] tempfiles", () => {
  it("accepts the tempfiles target and its retention, and rejects a bad retention", () => {
    const result = parseTomlConfig(
      `[housekeeping]\ntargets = ["tempfiles"]\ntempfiles_retention_hours = 48\n`,
    ).housekeeping;
    expect(result.targets).toEqual(["tempfiles"]);
    expect(result.tempfiles_retention_hours).toBe(48);
    expect(() => parseTomlConfig(`[housekeeping]\ntempfiles_retention_hours = 1.5\n`)).toThrow(
      /tempfiles_retention_hours must be a non-negative integer/,
    );
  });
});
