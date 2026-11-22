#!/usr/bin/env node
//
// Copy non-TypeScript asset files from `src/` into `dist/` after tsc.
//
// Sycamore ships several runtime asset files alongside its TS source:
//
//   - Tool `safety.md` files (`src/tools/<name>/safety.md`) — read at
//     registration time and injected into the LLM prompt as that
//     tool's safety block.
//   - Memory strategy prompts (`src/memory/strategies/.../*.md`) —
//     consolidation, compression, dream prompts loaded by the active
//     strategy at runtime.
//
// `tsc` compiles `.ts` → `.js` but doesn't copy `.md`. In dev that
// went unnoticed because the runtime always ran from the source
// tree; an `npm install -g`'d production package missing them surfaces
// as "Cannot open ... no such file or directory" the first time the
// agent's memory threshold trips, or the first time a tool's safety
// block is rendered.
//
// This script walks `src/` for `.md` files and copies each to the
// same relative path under `dist/`. Run after `tsc` from the
// `build` script in `package.json`. Idempotent — re-running never
// changes anything.

import { readdir, mkdir, copyFile, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const SRC = "src";
const DST = "dist";

/**
 * Collect every `.md` (and other configured asset) below `dir`,
 * recursively. Returns absolute-from-cwd paths so the copy step can
 * compute relative target paths cleanly.
 */
async function* walkAssets(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkAssets(path);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      yield path;
    }
  }
}

async function main() {
  // Sanity-check that tsc has run before we try to populate dist/.
  // Without this check, accidentally invoking `node scripts/copy-build-assets.mjs`
  // alone would silently create a half-populated `dist/` containing only
  // the markdown files.
  try {
    await stat(DST);
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error(
        `${DST}/ not found. Run \`tsc\` first; this script is the second half of \`npm run build\`.`,
        { cause: err },
      );
    }
    throw err;
  }

  let count = 0;
  for await (const src of walkAssets(SRC)) {
    const target = join(DST, relative(SRC, src));
    await mkdir(dirname(target), { recursive: true });
    await copyFile(src, target);
    count++;
  }
  // Quiet on success — `npm run build` is already noisy enough.
  // Operators / CI can verify via `find dist -name '*.md' | wc -l`.
  if (process.env.SYCAMORE_BUILD_VERBOSE) {
    console.log(`copy-build-assets: copied ${count} asset(s) from ${SRC}/ to ${DST}/`);
  }
}

main().catch((err) => {
  console.error(`copy-build-assets failed: ${err.message}`);
  process.exitCode = 1;
});
