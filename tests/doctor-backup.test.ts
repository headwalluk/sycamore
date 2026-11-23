import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupResults, readLastMirrorAt } from "../src/doctor/checks/backup.js";

const NOW = new Date("2026-11-23T09:00:00.000Z");
const HOURS = 60 * 60 * 1000;

function hoursBefore(hours: number): Date {
  return new Date(NOW.getTime() - hours * HOURS);
}

function lines(results: { status: string; message: string }[]): string[] {
  return results.map((result) => `${result.status}: ${result.message}`);
}

const scheduled = {
  dir: "/home/sam/backups",
  lastMirrorAt: hoursBefore(6),
  housekeeping: "enabled",
  housekeepingEnabled: true,
  targets: ["backup", "bios", "core", "long_term"],
  now: NOW,
} as const;

describe("backupResults", () => {
  it("says backups are off when [backup] dir isn't set", () => {
    expect(lines(backupResults({ ...scheduled, dir: undefined }))).toEqual([
      "info: backups are off: [backup] dir isn't set",
    ]);
  });

  it("is happy with a recent backup the housekeeping timer takes", () => {
    expect(lines(backupResults(scheduled))).toEqual([
      "ok: the last backup ran 6 hour(s) ago; the housekeeping timer takes one each night",
    ]);
  });

  it("accepts a recent backup from somewhere else, such as cron", () => {
    const results = backupResults({ ...scheduled, housekeepingEnabled: false });
    expect(lines(results)).toEqual([
      "ok: the last backup ran 6 hour(s) ago; housekeeping doesn't take them, so they come from cron or by hand",
    ]);
  });

  it("warns, with every missing step, when no backup has run and nothing schedules one", () => {
    const [result] = backupResults({
      ...scheduled,
      lastMirrorAt: undefined,
      housekeeping: "disabled",
      housekeepingEnabled: false,
      targets: ["bios"],
    });
    expect(result?.status).toBe("warn");
    expect(result?.message).toBe(
      "no backup has run yet: [backup] dir is set, but nothing schedules backups",
    );
    expect(result?.fix).toBe(
      'add "backup" to [housekeeping] targets, and set [housekeeping] enabled = true, and ' +
        "systemctl --user enable --now sycamore-housekeeping.timer (or run sycamore backup full from cron)",
    );
  });

  it("names only the missing step", () => {
    const [result] = backupResults({
      ...scheduled,
      lastMirrorAt: hoursBefore(24 * 5),
      targets: ["bios", "core", "long_term"],
    });
    expect(result?.message).toBe(
      "the last backup ran 5 days ago: [backup] dir is set, but nothing schedules backups",
    );
    expect(result?.fix).toBe(
      'add "backup" to [housekeeping] targets (or run sycamore backup full from cron)',
    );
  });

  it("points at the housekeeping log when the timer should be taking backups but isn't", () => {
    const [result] = backupResults({ ...scheduled, lastMirrorAt: hoursBefore(40) });
    expect(result?.status).toBe("warn");
    expect(result?.message).toBe(
      "the last backup ran 40 hour(s) ago, though the housekeeping timer should take one each night",
    );
    expect(result?.fix).toMatch(/journalctl --user -u sycamore-housekeeping\.service/);
  });
});

describe("readLastMirrorAt", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-doctor-backup-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is undefined before the first mirror", () => {
    expect(readLastMirrorAt(dir)).toBeUndefined();
  });

  it("reads the finish time from the mirror record", () => {
    writeFileSync(
      join(dir, ".last-mirror.json"),
      JSON.stringify({ completedAt: "2026-11-22T03:10:00.000Z", durationMs: 1200 }),
    );
    expect(readLastMirrorAt(dir)?.toISOString()).toBe("2026-11-22T03:10:00.000Z");
  });

  it("throws on a record it can't read, rather than reporting no backup", () => {
    writeFileSync(join(dir, ".last-mirror.json"), JSON.stringify({ durationMs: 1200 }));
    expect(() => readLastMirrorAt(dir)).toThrow(/no readable completedAt/);
  });
});
