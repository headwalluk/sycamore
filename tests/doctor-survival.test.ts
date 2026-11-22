import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Doctor must survive the config it diagnoses (M57). These run the real
 * `sycamore doctor` as a subprocess, in a temporary home, against configs
 * that would stop the daemon, and check it always finishes its report.
 */

const TSX = resolve("node_modules/.bin/tsx");
const ENTRY = resolve("src/cli/doctor-entry.ts");
/** A cold tsx start plus doctor's own child process, on a Raspberry Pi. */
const SUBPROCESS_TIMEOUT_MS = 120_000;

interface DoctorRun {
  status: number | null;
  stderr: string;
  report: {
    errors: number;
    warnings: number;
    groups: { name: string; results: { status: string; message: string; fix?: string }[] }[];
  } | null;
}

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sycamore-doctor-"));
  mkdirSync(join(home, ".sycamore"), { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function writeToml(text: string, mode = 0o600): void {
  const path = join(home, ".sycamore", "sycamore.toml");
  writeFileSync(path, text);
  chmodSync(path, mode);
}

function runDoctor(...args: string[]): DoctorRun {
  const result = spawnSync(TSX, [ENTRY, "doctor", "--json", ...args], {
    env: { ...process.env, HOME: home, XDG_DATA_HOME: join(home, ".local/share"), NO_COLOR: "1" },
    encoding: "utf-8",
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  // A run with no JSON report leaves report null; each test asserts it isn't,
  // with stderr as the failure message.
  const isJson = result.stdout.trimStart().startsWith("{");
  const report = isJson ? (JSON.parse(result.stdout) as DoctorRun["report"]) : null;
  return { status: result.status, stderr: result.stderr, report };
}

function messages(run: DoctorRun, group: string): string[] {
  return (
    run.report?.groups
      .find((entry) => entry.name === group)
      ?.results.map((result) => `${result.status}: ${result.message}`) ?? []
  );
}

describe("sycamore doctor survives a bad config", { timeout: SUBPROCESS_TIMEOUT_MS }, () => {
  it("reports a missing sycamore.toml and how to create it", () => {
    const run = runDoctor();
    expect(run.report, run.stderr).not.toBeNull();
    expect(run.status).toBe(1);
    const config = run.report?.groups.find((group) => group.name === "Config")?.results ?? [];
    expect(config[0]?.status).toBe("error");
    expect(config[0]?.message).toMatch(/doesn't exist/);
    expect(config[0]?.fix).toBe("sycamore init");
  });

  it("reports a world-readable sycamore.toml instead of refusing to run", () => {
    writeToml('[log]\nlevel = "info"\n', 0o644);
    const run = runDoctor();
    expect(run.report, run.stderr).not.toBeNull();
    expect(run.status).toBe(1);
    const config = messages(run, "Config");
    expect(config).toContainEqual(expect.stringMatching(/^error: .* is mode 0644/));
    expect(config).toContainEqual(
      expect.stringMatching(/^error: the daemon wouldn't start: .*unsafe file permissions/),
    );
  });

  it("reports TOML that doesn't parse", () => {
    writeToml("[log\nlevel = info\n");
    const run = runDoctor();
    expect(run.report, run.stderr).not.toBeNull();
    expect(run.status).toBe(1);
    expect(messages(run, "Config")).toContainEqual(
      expect.stringMatching(/^error: it isn't valid TOML/),
    );
  });

  it("reports a setting Sycamore rejects, with the daemon's own error", () => {
    writeToml("[uploads]\nbogus = 1\n");
    const run = runDoctor();
    expect(run.report, run.stderr).not.toBeNull();
    expect(run.status).toBe(1);
    const config = messages(run, "Config");
    expect(config).toContainEqual(
      expect.stringMatching(/^error: Sycamore rejects it: .*unknown key/),
    );
    expect(config).toContainEqual(
      expect.stringMatching(/^error: the daemon wouldn't start: .*unknown key/),
    );
  });

  it("passes a valid config", () => {
    writeToml('[log]\nlevel = "info"\n');
    const run = runDoctor();
    expect(run.report, run.stderr).not.toBeNull();
    expect(messages(run, "Config")).toEqual([
      expect.stringMatching(/^ok: .* is mode 0600$/),
      "ok: it parses, and every setting Sycamore checks is valid",
      "ok: the daemon would start with it",
    ]);
  });

  it("flags a typo the daemon would silently ignore", () => {
    writeToml("[memory.consolidation]\nthreshhold_tokens = 40000\n");
    const run = runDoctor();
    expect(run.report, run.stderr).not.toBeNull();
    expect(messages(run, "Config")).toContain("ok: the daemon would start with it");
    expect(messages(run, "Settings")).toContainEqual(
      expect.stringMatching(/^warn: .*threshhold_tokens .*did you mean threshold_tokens/),
    );
  });

  it("refuses a malformed --since before doing anything", () => {
    const run = runDoctor("--since", "soon");
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/--since takes a version/);
  });
});
