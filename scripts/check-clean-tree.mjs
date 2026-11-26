#!/usr/bin/env node
//
// Refuse to pack from a working tree whose build inputs differ from git.
//
// `npm pack` runs `prepack`, which compiles `src/` from disk, not from
// the commit. So a tarball packed with uncommitted or untracked work on
// disk ships that work while `--version` reports the committed number.
// That's how one 0.48.x tarball shipped a reverted change for three
// weeks. This script runs first in `prepack` and stops the pack when
// anything that ends up in the tarball isn't committed.
//
// What it checks: `src/`, the TypeScript build config, package metadata,
// npm's always-included files, and every entry in `package.json`'s
// `files` list. Untracked files elsewhere (notes, scratch directories)
// don't count, because they never reach the tarball.
//
// When it lets the pack through anyway:
//
//   - `npm pack --dry-run` writes no tarball, so it only warns. The
//     pack-shape test relies on this.
//   - A tree that isn't a git checkout (a `git archive` export, as the
//     Podman image build uses) is clean by construction, so it passes
//     with a note.
//   - SYCAMORE_PACK_ALLOW_DIRTY=1 packs deliberately-uncommitted work,
//     with a warning naming the files. Never use it for a release.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ALLOW_DIRTY_VARIABLE = "SYCAMORE_PACK_ALLOW_DIRTY";
const ALLOW_DIRTY_VALUE = "1";

/** Inputs that shape the tarball but aren't in `files`. */
const BUILD_INPUTS = [
  "src",
  "package.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
];

function say(message) {
  process.stderr.write(`check-clean-tree: ${message}\n`);
}

function isGitCheckout() {
  try {
    const output = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.trim() === "true";
    // eslint-disable-next-line house/no-swallowed-catch -- any failure means "not a checkout"; the caller reports it
  } catch {
    // Not a checkout, or git isn't installed. Either way there's no
    // commit to compare against; the caller reports that.
    return false;
  }
}

function packagedPaths() {
  const pkg = JSON.parse(readFileSync("package.json", "utf-8"));
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  return [...BUILD_INPUTS, ...files];
}

function dirtyEntries(paths) {
  const output = execFileSync(
    "git",
    ["status", "--porcelain", "--untracked-files=all", "--", ...paths],
    { encoding: "utf-8" },
  );
  return output.split("\n").filter((line) => line.trim() !== "");
}

function main() {
  if (!isGitCheckout()) {
    say("not a git checkout, so there's no commit to compare against; packing as it is");
    return;
  }

  const dirty = dirtyEntries(packagedPaths());
  if (dirty.length === 0) return;

  const listing = dirty.map((line) => `  ${line}`).join("\n");
  const isDryRun = process.env.npm_config_dry_run === "true";
  if (isDryRun) {
    say(`dry run, so not stopping; a real pack would refuse these:\n${listing}`);
    return;
  }

  const isOverridden = process.env[ALLOW_DIRTY_VARIABLE] === ALLOW_DIRTY_VALUE;
  if (isOverridden) {
    say(
      `WARNING: ${ALLOW_DIRTY_VARIABLE}=${ALLOW_DIRTY_VALUE}, so packing uncommitted work.\n` +
        `This tarball doesn't match any commit:\n${listing}`,
    );
    return;
  }

  say(
    `refusing to pack: these files differ from the last commit, and the tarball\n` +
      `would ship them while reporting the committed version:\n${listing}\n` +
      `Commit or stash them first. To pack work in progress on purpose, run\n` +
      `${ALLOW_DIRTY_VARIABLE}=${ALLOW_DIRTY_VALUE} npm pack`,
  );
  process.exit(1);
}

main();
