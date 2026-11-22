/**
 * Smoke test for the shape of the tarball `npm publish` would upload.
 *
 * We want confidence that the package ships with the right bin + templates
 * + assets well before we actually hit the npm registry. Without this
 * test, a stray edit to `package.json`'s `files` allowlist or a rename in
 * `bin/` / `templates/` could silently break first-run provisioning for
 * operators — and we'd only find out when one reported it.
 *
 * The test runs `npm pack --dry-run --json` which produces a manifest
 * without actually writing a tarball to disk. It isn't fast: `prepack`
 * still runs the full `tsc` build (about 30s on a Pi), hence the long
 * hook timeout.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** `npm pack` runs the `prepack` build, which takes tens of seconds on slow hosts. */
const NPM_PACK_TIMEOUT_MS = 180_000;

interface PackedFile {
  path: string;
  size: number;
  mode: number;
}

interface PackManifest {
  name: string;
  version: string;
  files: PackedFile[];
}

function runNpmPack(): PackManifest {
  const stdout = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: process.cwd(),
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return singleManifest(JSON.parse(stdout) as unknown);
}

/**
 * npm 11 prints an array with one manifest per package; npm 12 prints an
 * object keyed by package name. Accept either, as long as there's exactly
 * one manifest and it has the fields the assertions read.
 */
function singleManifest(parsed: unknown): PackManifest {
  const isArray = Array.isArray(parsed);
  const isObject = typeof parsed === "object" && parsed !== null;
  if (!isArray && !isObject) {
    throw new Error("npm pack --json printed neither an array nor an object");
  }
  const manifests: unknown[] = isArray ? parsed : Object.values(parsed);
  expect(manifests).toHaveLength(1);
  const [manifest] = manifests;
  const hasFields =
    typeof manifest === "object" &&
    manifest !== null &&
    "name" in manifest &&
    "version" in manifest &&
    "files" in manifest &&
    Array.isArray(manifest.files);
  if (!hasFields) {
    throw new Error("npm pack --json manifest is missing name, version or files");
  }
  return manifest as PackManifest;
}

describe("npm pack shape", () => {
  let manifest: PackManifest;
  let paths: Set<string>;

  beforeAll(() => {
    manifest = runNpmPack();
    paths = new Set(manifest.files.map((f) => f.path));
  }, NPM_PACK_TIMEOUT_MS);

  it("produces a manifest with the current package name and version", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf-8")) as {
      name: string;
      version: string;
    };
    expect(manifest.name).toBe(pkg.name);
    expect(manifest.version).toBe(pkg.version);
  });

  it("ships LICENSE, README, and package.json (npm defaults)", () => {
    expect(paths.has("LICENSE")).toBe(true);
    expect(paths.has("README.md")).toBe(true);
    expect(paths.has("package.json")).toBe(true);
  });

  it("ships the CLI entry with the executable bit set", () => {
    expect(paths.has("bin/sycamore")).toBe(true);
    const entry = manifest.files.find((f) => f.path === "bin/sycamore");
    expect(entry).toBeDefined();
    // Owner executable bit (0o100) is the load-bearing one — `npm install`
    // relies on it to wire up the bin shim.
    expect((entry!.mode & 0o100) !== 0).toBe(true);
  });

  it("ships every stock template provision() expects on first run", () => {
    // Paired with src/provision.ts — if any of these drop out of the
    // allowlist, first-run provisioning for a fresh operator breaks.
    const required = [
      "templates/SOUL.md",
      "templates/SAFETY.md",
      "templates/memory/core.md",
      "templates/memory/long-term/.gitkeep",
      "templates/memory/short-term/.gitkeep",
      "templates/sycamore-sample.toml",
    ];
    for (const path of required) {
      expect(paths.has(path), `missing from tarball: ${path}`).toBe(true);
    }
  });

  it("ships the avatar asset provision() copies into ~/.sycamore/", () => {
    expect(paths.has("assets/sycamore-favicon.png")).toBe(true);
  });

  it("ships the bundled docs the daemon mirrors for the self-docs TOC block", () => {
    // M45: the daemon syncs docs/ into ~/.local/share/sycamore/docs at startup
    // and injects docs/TOC.md as a context block. If docs/ drops out of the
    // tarball, an `npm install -g`'d agent has no self-documentation.
    expect(paths.has("docs/TOC.md")).toBe(true);
    expect(paths.has("docs/housekeeping.md")).toBe(true);
    expect(paths.has("docs/sycamore-protocol/overview.md")).toBe(true);
    expect(paths.has("docs/cli.md")).toBe(true);
    expect(paths.has("docs/installation.md")).toBe(true);
    // The old pre-rebuild configuration doc must not come back.
    expect(paths.has("docs/configuration.md")).toBe(false);
  });

  it("ships the compiled dist entry when dist/ has been built", () => {
    // `npm pack` only includes files that exist on disk, so this branch
    // depends on whether `npm run build` has run. In CI the build step
    // precedes the test step; locally, developers who haven't built yet
    // get a clear skip-with-reason rather than a mystery failure.
    if (!existsSync(join("dist", "app.js"))) {
      console.warn(
        "dist/app.js not found on disk — skipping compiled-entry checks. " +
          "Run `npm run build` before `npm test` to exercise this branch.",
      );
      return;
    }
    expect(paths.has("dist/app.js")).toBe(true);
    const pkg = JSON.parse(readFileSync("package.json", "utf-8")) as {
      main: string;
      bin: Record<string, string>;
    };
    // `main` and `bin` targets must be inside the tarball. An operator
    // running `npm install -g` otherwise gets a package that can't resolve
    // its own entry point.
    const mainPath = pkg.main.replace(/^\.\//, "");
    expect(paths.has(mainPath), `package.json main points outside tarball: ${pkg.main}`).toBe(true);
    for (const [name, relPath] of Object.entries(pkg.bin)) {
      const binPath = relPath.replace(/^\.\//, "");
      expect(
        paths.has(binPath),
        `package.json bin.${name} points outside tarball: ${relPath}`,
      ).toBe(true);
    }
  });

  it("does not leak dev-only files or secrets", () => {
    // The `files` allowlist in package.json is the fence. Anything that
    // starts with one of these prefixes indicates the allowlist is broken
    // or npm's default-include behaviour is misbehaving. Secrets leakage
    // (a stray .env copied into the tarball) would be catastrophic — hence
    // the explicit check.
    const forbiddenPrefixes = [
      "var/",
      "tests/",
      "dev-notes/",
      "node_modules/",
      "src/",
      ".git/",
      ".github/",
    ];
    const forbiddenExact = [
      ".env",
      ".env.example",
      "tsconfig.json",
      "tsconfig.build.json",
      "vitest.config.ts",
      "eslint.config.js",
      "knexfile.ts",
    ];
    for (const path of paths) {
      for (const prefix of forbiddenPrefixes) {
        expect(path.startsWith(prefix), `forbidden prefix in tarball: ${path}`).toBe(false);
      }
      expect(forbiddenExact.includes(path), `forbidden file in tarball: ${path}`).toBe(false);
    }
  });

  it("only ships content under the declared top-level allowlist", () => {
    // `package.json` declares files: ["bin/", "dist/", "templates/",
    // "assets/", "systemd/", "scripts/", "docs/"]. npm also auto-includes
    // LICENSE, README.md, package.json regardless of the allowlist.
    // Everything in the tarball must fall into one of those buckets —
    // a stray top-level path means someone added files without
    // updating the allowlist (or vice versa).
    const allowedPrefixes = [
      "bin/",
      "dist/",
      "templates/",
      "assets/",
      "systemd/",
      "scripts/",
      "docs/",
    ];
    const allowedExact = new Set(["LICENSE", "README.md", "package.json"]);
    for (const path of paths) {
      const inPrefix = allowedPrefixes.some((p) => path.startsWith(p));
      const inExact = allowedExact.has(path);
      expect(inPrefix || inExact, `unexpected top-level path in tarball: ${path}`).toBe(true);
    }
  });

  it("ships the systemd unit template so `sycamore init` can drop it", () => {
    // Without this in the tarball, an `npm install -g`'d Sycamore
    // would have a working binary but init would fall back to
    // skipping the systemd unit drop — the operator would have to
    // hand-write `~/.config/systemd/user/sycamore.service`.
    expect(paths.has("systemd/sycamore.service")).toBe(true);
  });

  it("ships the optional dream-timer units so the operator can opt in", () => {
    // Pair: `sycamore-dream.service` is a `Type=oneshot` invocation of
    // `sycamore memory dream`; `sycamore-dream.timer` schedules it.
    // Provisioned by `sycamore init` (skip-if-exists) but not enabled
    // by default — operators run `systemctl --user enable --now
    // sycamore-dream.timer` when ready.
    expect(paths.has("systemd/sycamore-dream.service")).toBe(true);
    expect(paths.has("systemd/sycamore-dream.timer")).toBe(true);
  });

  it("ships the runtime markdown assets sibling to compiled JS", () => {
    // tsc only compiles .ts → .js; non-TS asset files (tool
    // safety.md blocks, memory-strategy prompts) need a separate
    // copy step. Without them, an `npm install -g`'d daemon hits
    // ENOENT the moment a tool's safety block is rendered or the
    // first time consolidation/dream/compression triggers.
    // `scripts/copy-build-assets.mjs` is the copy step; this test
    // is the gate that catches it being skipped.

    // Tool safety.md files — every tool that has one in src/ should
    // ship its compiled sibling.
    expect(paths.has("dist/tools/shell-exec/safety.md")).toBe(true);
    expect(paths.has("dist/tools/file-read/safety.md")).toBe(true);
    expect(paths.has("dist/tools/file-write/safety.md")).toBe(true);
    expect(paths.has("dist/tools/web-fetch/safety.md")).toBe(true);
    expect(paths.has("dist/tools/web-search/safety.md")).toBe(true);
    expect(paths.has("dist/tools/secrets/safety.md")).toBe(true);
    expect(paths.has("dist/tools/backup-restore/safety.md")).toBe(true);

    // Memory strategy prompts.
    const strategy = "dist/memory/strategies/standard-2026-04";
    expect(paths.has(`${strategy}/consolidation-prompt.md`)).toBe(true);
    expect(paths.has(`${strategy}/dream-prompt.md`)).toBe(true);
    expect(paths.has(`${strategy}/compression-trigger-prompt.md`)).toBe(true);
    expect(paths.has(`${strategy}/compression-assistant-prompt.md`)).toBe(true);
    expect(paths.has(`${strategy}/compression-tool-results-prompt.md`)).toBe(true);
  });
});

describe("reading npm pack's JSON", () => {
  const manifest = { name: "@headwall/sycamore", version: "1.0.0", files: [] };

  it("accepts npm 11's array of manifests", () => {
    expect(singleManifest([manifest])).toEqual(manifest);
  });

  it("accepts npm 12's object keyed by package name", () => {
    expect(singleManifest({ "@headwall/sycamore": manifest })).toEqual(manifest);
  });

  it("refuses a manifest without a files list", () => {
    expect(() => singleManifest([{ name: "x", version: "1.0.0" }])).toThrow(/missing/);
  });
});
