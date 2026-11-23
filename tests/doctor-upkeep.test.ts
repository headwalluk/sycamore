import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { resolveDirectories } from "../src/directories.js";
import { helperResults } from "../src/doctor/checks/helpers.js";
import { leftoverPathResults, leftoverRowResults } from "../src/doctor/checks/leftovers.js";
import {
  changeEventResults,
  monologueProgramResults,
  reflectionsFix,
  staleLockResults,
  upkeepResults,
} from "../src/doctor/checks/upkeep.js";

function lines(results: { status: string; message: string }[]): string[] {
  return results.map((result) => `${result.status}: ${result.message}`);
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sycamore-doctor-upkeep-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("upkeepResults", () => {
  const healthy = {
    dream: "enabled",
    housekeeping: "enabled",
    housekeepingEnabled: true,
    targets: ["bios", "core", "long_term"],
  } as const;

  it("passes a dream with housekeeping that files its output", () => {
    expect(lines(upkeepResults(healthy))).toEqual([
      "ok: sycamore-dream.timer is enabled",
      "ok: housekeeping runs, and files what the dream writes",
    ]);
  });

  it("is an error when the dream runs and housekeeping doesn't", () => {
    const results = upkeepResults({ ...healthy, housekeepingEnabled: false });
    expect(lines(results)[1]).toMatch(/^error: the dream runs but housekeeping doesn't/);
    expect(results[1]?.fix).toBe("set [housekeeping] enabled = true");
  });

  it("names the targets the default leaves out", () => {
    const results = upkeepResults({ ...healthy, targets: ["bios"] });
    expect(lines(results)[1]).toBe(
      "error: [housekeeping] targets leaves out core and long_term, which file what the dream writes",
    );
  });

  it("warns when there's no dream, and skips without systemd", () => {
    expect(lines(upkeepResults({ ...healthy, dream: "disabled" }))[0]).toMatch(
      /^warn: .*isn't enabled/,
    );
    expect(lines(upkeepResults({ ...healthy, dream: "unknown" }))[0]).toMatch(/^skipped:/);
  });
});

describe("staleLockResults", () => {
  it("ignores a recent lock and reports an old one whose holder is gone", () => {
    const lock = join(dir, "dream.lock");
    writeFileSync(lock, "");
    expect(staleLockResults(lock)).toEqual([]);

    const longAgo = Date.now() / 1000 - 12 * 3600;
    utimesSync(lock, longAgo, longAgo);
    expect(lines(staleLockResults(lock))[0]).toMatch(/^warn: .*12 hours old/);
  });

  it("leaves alone an old lock whose holder is still running", () => {
    const lock = join(dir, "dream.lock");
    writeFileSync(lock, JSON.stringify({ holder: "housekeeping", pid: process.pid }));
    const longAgo = Date.now() / 1000 - 12 * 3600;
    utimesSync(lock, longAgo, longAgo);
    expect(staleLockResults(lock)).toEqual([]);
  });
});

describe("changeEventResults", () => {
  it("reports failed change events with their reason, and counts pending ones", () => {
    const dbPath = join(dir, "sycamore.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE memory_changes (summary TEXT, status TEXT, result TEXT);
      INSERT INTO memory_changes VALUES ('WhatsApp was removed', 'failed', '{"reason":"core.md: line 3 is out of range"}');
      INSERT INTO memory_changes VALUES ('The panel was retired', 'pending', NULL);
      INSERT INTO memory_changes VALUES ('Cron became programs', 'applied', '{}');
    `);
    db.close();
    expect(lines(changeEventResults(dbPath))).toEqual([
      'warn: the change "WhatsApp was removed" failed three times and was given up: core.md: line 3 is out of range',
      "info: 1 change event(s) waiting for the next dream (sycamore memory changes)",
    ]);
  });
});

describe("monologueProgramResults", () => {
  function programsDb(rows: [string, string, string, string][]): string {
    const dbPath = join(dir, "sycamore.sqlite");
    const db = new Database(dbPath);
    db.exec(
      "CREATE TABLE programs (name TEXT, schedule_kind TEXT, conversation_mode TEXT, status TEXT)",
    );
    const insert = db.prepare("INSERT INTO programs VALUES (?, ?, ?, ?)");
    for (const row of rows) insert.run(...row);
    db.close();
    return dbPath;
  }

  const allOn = { isMonologueOn: true, isDaydreamOn: true };

  it("says nothing when the monologue is off", () => {
    const dbPath = programsDb([]);
    expect(monologueProgramResults(dbPath, { ...allOn, isMonologueOn: false })).toEqual([]);
  });

  it("warns when the monologue is on but no monologue program is active", () => {
    const dbPath = programsDb([
      ["digest", "cron", "ephemeral", "active"],
      ["reflections", "daydream", "monologue", "paused"],
    ]);
    expect(lines(monologueProgramResults(dbPath, allOn))).toEqual([
      "warn: the inner monologue is on, but no monologue program is active, so note_to_self notes are never read",
    ]);
  });

  it("suggests a reflections program whose prompt file exists, as a path to copy", () => {
    const dbPath = programsDb([]);
    const [result] = monologueProgramResults(dbPath, allOn);
    expect(result?.fix).toBe(reflectionsFix());

    const promptPath = /--prompt-file (\S+)$/.exec(result?.fix ?? "")?.[1] ?? "";
    expect(promptPath).toMatch(/^\/.*templates\/daydreams\/daydream-reflect\.md$/);
    expect(existsSync(promptPath)).toBe(true);
  });

  it("warns when the only monologue programs are daydreams and the daydream timer is off", () => {
    const dbPath = programsDb([["reflections", "daydream", "monologue", "active"]]);
    expect(lines(monologueProgramResults(dbPath, { ...allOn, isDaydreamOn: false }))).toEqual([
      "warn: the monologue program(s) reflections run on the daydream schedule, but [daydream] is off, so they never run",
    ]);
  });

  it("passes an active reflections program on the daydream schedule", () => {
    const dbPath = programsDb([["reflections", "daydream", "monologue", "active"]]);
    expect(lines(monologueProgramResults(dbPath, allOn))).toEqual([
      "ok: 1 monologue program(s) read the agent's notes",
    ]);
  });
});

describe("helperResults", () => {
  function helper(slug: string, readme: string | null, marker?: object): void {
    mkdirSync(join(dir, slug), { recursive: true });
    if (readme !== null) writeFileSync(join(dir, slug, "README.md"), readme);
    if (marker) writeFileSync(join(dir, slug, ".sycamore-component.json"), JSON.stringify(marker));
  }

  it("counts helpers that parse and names the ones that don't", () => {
    helper("good", "---\nname: good\ndescription: Does a thing\n---\n# good\n");
    helper("broken", "---\ndescription: one: two: three\n  bad indent\n---\n");
    helper("notes", null);
    const text = lines(helperResults(dir, undefined));
    expect(text[0]).toBe(`ok: 1 helper(s) the agent can see, in ${dir}`);
    expect(text).toContainEqual(expect.stringMatching(/^warn: broken's README\.md doesn't parse/));
    expect(text).toContainEqual(
      "info: notes/ has no README.md, so the agent doesn't see it as a helper",
    );
  });

  it("notes components installed from another hub", () => {
    const marker = {
      hub: "http://erp0.local:4020",
      type: "helper",
      slug: "good",
      version: "1.0.0",
      content_hash: "sha256:x",
      pinned: false,
      installed_at: "2026-10-06T00:00:00.000Z",
    };
    helper("good", "---\nname: good\ndescription: Does a thing\n---\n", marker);
    const text = lines(helperResults(dir, "http://sycamorehub.local:4020"));
    expect(text[1]).toMatch(
      /^info: good came from http:\/\/erp0\.local:4020, not the configured hub/,
    );
    expect(lines(helperResults(dir, "http://erp0.local:4020"))).toHaveLength(1);
  });
});

describe("leftovers", () => {
  it("finds WhatsApp's files", () => {
    const dirs = resolveDirectories({}, dir);
    mkdirSync(join(dirs.data, "whatsapp"), { recursive: true });
    writeFileSync(join(dirs.data, "whatsapp", "creds.json"), "{}");
    mkdirSync(join(dirs.data, "whatsapp.broken-20260423"), { recursive: true });
    const text = lines(leftoverPathResults(dirs));
    expect(text).toHaveLength(2);
    expect(text[0]).toMatch(
      /^warn: .*data\/whatsapp \(1 files\) is left over from WhatsApp, removed in 0\.63\.0/,
    );
  });

  it("counts WhatsApp's conversations and identifiers, and skips missing tables", () => {
    const dbPath = join(dir, "sycamore.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversations (gateway_kind TEXT, origin TEXT, status TEXT);
      INSERT INTO conversations VALUES ('whatsapp', 'whatsapp', 'active');
      INSERT INTO conversations VALUES ('whatsapp', 'whatsapp', 'finalized');
      INSERT INTO conversations VALUES (NULL, 'socket', 'active');
    `);
    db.close();
    expect(lines(leftoverRowResults(dbPath))).toEqual([
      "warn: 1 open WhatsApp conversations, left over from WhatsApp, removed in 0.63.0",
    ]);
  });
});
