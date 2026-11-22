/**
 * `scripts/check-clean-tree.mjs` runs first in `prepack` and stops a pack
 * whose build inputs differ from the last commit. Each test builds a
 * throwaway git repo shaped like the package and runs the script in it.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve("scripts/check-clean-tree.mjs");

interface RunResult {
  status: number | null;
  stderr: string;
}

describe("prepack clean-tree guard", () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "sycamore-clean-tree-"));
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  function git(...args: string[]): void {
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd: repo,
        stdio: "ignore",
      },
    );
  }

  /** A committed package with `src/`, a `files` entry and an unrelated notes directory. */
  function makeCommittedPackage(): void {
    mkdirSync(join(repo, "src"));
    mkdirSync(join(repo, "bin"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", files: ["bin/"] }));
    writeFileSync(join(repo, "src", "app.ts"), "export const a = 1;\n");
    writeFileSync(join(repo, "bin", "x"), "#!/bin/sh\n");
    git("init", "--quiet");
    git("add", "-A");
    git("commit", "--quiet", "-m", "initial");
  }

  function run(extraEnv: Record<string, string> = {}): RunResult {
    // Start from the parent's environment without the two switches, so a
    // test run under `npm` (which sets npm_config_*) can't leak them in.
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.npm_config_dry_run;
    delete env.SYCAMORE_PACK_ALLOW_DIRTY;
    Object.assign(env, extraEnv);
    const result = spawnSync(process.execPath, [SCRIPT], { cwd: repo, env, encoding: "utf-8" });
    return { status: result.status, stderr: result.stderr };
  }

  it("lets a clean tree pack without a word", () => {
    makeCommittedPackage();
    expect(run()).toEqual({ status: 0, stderr: "" });
  });

  it("refuses when a file under src/ has uncommitted changes, naming the file", () => {
    makeCommittedPackage();
    writeFileSync(join(repo, "src", "app.ts"), "export const a = 2;\n");
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to pack");
    expect(result.stderr).toContain("src/app.ts");
  });

  it("refuses when an untracked file sits in a directory the package ships", () => {
    makeCommittedPackage();
    writeFileSync(join(repo, "bin", "extra"), "#!/bin/sh\n");
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("bin/extra");
  });

  it("refuses when a change is staged but not committed", () => {
    makeCommittedPackage();
    writeFileSync(join(repo, "src", "new.ts"), "export const b = 1;\n");
    git("add", "src/new.ts");
    expect(run().status).toBe(1);
  });

  it("ignores untracked files outside the package's inputs", () => {
    makeCommittedPackage();
    mkdirSync(join(repo, "notes"));
    writeFileSync(join(repo, "notes", "scratch.md"), "thinking\n");
    expect(run()).toEqual({ status: 0, stderr: "" });
  });

  it("only warns on a dry run, listing what a real pack would refuse", () => {
    makeCommittedPackage();
    writeFileSync(join(repo, "src", "app.ts"), "export const a = 2;\n");
    const result = run({ npm_config_dry_run: "true" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("dry run");
    expect(result.stderr).toContain("src/app.ts");
  });

  it("packs uncommitted work with a warning when SYCAMORE_PACK_ALLOW_DIRTY=1", () => {
    makeCommittedPackage();
    writeFileSync(join(repo, "src", "app.ts"), "export const a = 2;\n");
    const result = run({ SYCAMORE_PACK_ALLOW_DIRTY: "1" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("WARNING");
    expect(result.stderr).toContain("src/app.ts");
  });

  it("passes a tree that isn't a git checkout, such as a git archive export, with a note", () => {
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", files: ["bin/"] }));
    const result = run({ GIT_CEILING_DIRECTORIES: tmpdir() });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("not a git checkout");
  });
});
