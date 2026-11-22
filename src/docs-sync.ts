/**
 * Bundled-docs sync (M45).
 *
 * Sycamore ships its operator-facing docs (`docs/`, including a `TOC.md`) inside
 * the npm package. On every daemon start we mirror them into the XDG docs data
 * dir (`~/.local/share/sycamore/docs`), so the on-disk copy — and the docs TOC
 * context block built from it — always tracks the *installed* version.
 *
 * Startup (not `sycamore init`) is the right home for this: the upgrade path is
 * `npm install -g <new>.tgz` then restart, which never re-runs init. A boot-time
 * mirror means an upgrade refreshes the docs for free.
 *
 * Best-effort: a missing source or a copy failure is logged, never fatal — the
 * worst case is the docs TOC block is simply absent that boot.
 */

import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./lib/log.js";

/**
 * Resolve the package's shipped `docs/` directory from this module's location.
 * Works for both the source path (`src/docs-sync.ts`) and the compiled path
 * (`dist/docs-sync.js`) — each is one level below the package root.
 */
export function bundledDocsDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "docs");
}

/**
 * Mirror the bundled docs into `targetDir`. `sourceDir` defaults to the shipped
 * `docs/`. Returns nothing — the daemon calls this for its side effect at
 * startup, after ensuring the data directories exist.
 *
 * This is a true mirror, not a merge: the target is cleared first so files that
 * were renamed or removed in the package don't linger. A plain recursive copy
 * leaves orphans behind — e.g. dropping the numeric filename prefixes (44c1a2f)
 * left stale `01-`/`02-`/`03-` duplicates alongside the renamed files on every
 * upgraded node, so the agent could `file_read` a subtly-outdated copy.
 *
 * Safe to clear because the target is exclusively Sycamore's bundled-docs
 * mirror (read-only to the agent); operator content lives in its own
 * configured context dirs, never here. The single-shot startup timing means no
 * reader races the brief clear-then-copy window.
 */
export function syncBundledDocs(targetDir: string, sourceDir: string = bundledDocsDir()): void {
  if (!existsSync(sourceDir)) {
    log.warn("docs sync: bundled docs directory not found, skipping", { sourceDir });
    return;
  }
  // Guard against a misconfiguration that would have us delete the source.
  if (resolve(targetDir) === resolve(sourceDir)) {
    log.warn("docs sync: target equals source, skipping", { targetDir });
    return;
  }
  try {
    rmSync(targetDir, { recursive: true, force: true });
    cpSync(sourceDir, targetDir, { recursive: true });
    log.debug("docs sync: mirrored bundled docs", { sourceDir, targetDir });
  } catch (err) {
    log.warn("docs sync: failed to mirror bundled docs", { sourceDir, targetDir, error: err });
  }
}
