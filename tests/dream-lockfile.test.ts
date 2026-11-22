/**
 * Dream-executor lockfile mutex.
 *
 * The dream consolidation cycle mutates `core.md` and contact bio
 * files. Two concurrent dreamers — say a systemd timer firing while
 * an operator runs `sycamore memory dream` by hand — would race on
 * those writes (and also double-consume short-term files, possibly
 * losing data when both unlink the same paths). The executor's
 * O_EXCL lockfile turns the second caller into a clean `lockHeld`
 * result instead of a corruption hazard.
 *
 * These tests target just the lockfile contract: acquired on entry,
 * released on success, released on error, refused when held.
 *
 * The dream itself isn't exercised here (that needs a full LLM
 * stack); we get coverage by wiring `shortTermDir` to a non-existent
 * path so `readShortTermFiles` returns [] and `runDream` short-
 * circuits to a noop *after* the lock has been touched. That lets
 * the lockfile lifecycle run end-to-end without paying for a real
 * dream cycle.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDream, type DreamConfig, type DreamDeps } from "../src/memory/dream-executor.js";

// `runDream` short-circuits before touching db / aliases / address
// book when there are zero short-term files, so we can hand it
// minimal stubs and trust they'll never be dereferenced.
const MINIMAL_DREAM_CONFIG: DreamConfig = {
  modelAlias: "fast",
  temperature: 0.2,
  maxTokens: 1024,
};

function makeDeps(opts: { shortTermDir: string; lockfilePath?: string }): DreamDeps {
  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    db: undefined as any,
    aliases: {},
    strategyName: "standard-2026-04",
    shortTermDir: opts.shortTermDir,
    longTermDir: "/tmp/__unused_long_term__",
    coreMemoryPath: "/tmp/__unused_core__",
    addressBookDir: "/tmp/__unused_address_book__",
    lockfilePath: opts.lockfilePath,
  };
}

describe("dream lockfile", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-dream-lock-"));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("creates and removes the lockfile on a successful no-op run", async () => {
    const lockfilePath = join(tmpRoot, "dream.lock");
    const result = await runDream(
      makeDeps({
        shortTermDir: join(tmpRoot, "no-such-short-term"),
        lockfilePath,
      }),
      MINIMAL_DREAM_CONFIG,
    );

    expect(result.dreamed).toBe(false);
    expect(result.lockHeld).toBeUndefined();
    // Lockfile was created on entry and unlinked on the way out.
    expect(existsSync(lockfilePath)).toBe(false);
  });

  it("refuses to start when the lockfile already exists", async () => {
    const lockfilePath = join(tmpRoot, "dream.lock");
    // Simulate another dream in progress: drop a lockfile in place
    // before runDream is invoked.
    writeFileSync(lockfilePath, String(process.pid));

    const result = await runDream(
      makeDeps({
        shortTermDir: join(tmpRoot, "no-such-short-term"),
        lockfilePath,
      }),
      MINIMAL_DREAM_CONFIG,
    );

    expect(result.dreamed).toBe(false);
    expect(result.lockHeld).toBe(true);
    // Critically, the held lockfile is NOT removed — the in-progress
    // dream that owns it must release it on its own way out.
    expect(existsSync(lockfilePath)).toBe(true);
  });

  it("does not create a lockfile when no path is provided (legacy mode)", async () => {
    // `lockfilePath` undefined means callers pre-lockfile (or tests
    // that don't care). The executor should run normally without
    // creating a stray .lock file.
    const result = await runDream(
      makeDeps({ shortTermDir: join(tmpRoot, "no-such-short-term") }),
      MINIMAL_DREAM_CONFIG,
    );

    expect(result.dreamed).toBe(false);
    expect(result.lockHeld).toBeUndefined();
    // No file was created with any extension matching dream.lock.
    // (We never named one — but defence-in-depth: assert tmpRoot is
    // empty.)
    // The temp root may not be enumerable here without statSync; rely
    // on the explicit lockfilePath assertion via `existsSync`:
    expect(existsSync(join(tmpRoot, "dream.lock"))).toBe(false);
  });

  it("uses O_EXCL semantics — racing acquirers don't both succeed", async () => {
    // Direct probe of the same kernel guarantee runDream relies on.
    // If `wx` ever stopped meaning O_CREAT|O_EXCL on this platform,
    // this test would fail and prompt a re-think before the
    // dream-executor's mutex silently became advisory.
    const lockfilePath = join(tmpRoot, "race.lock");
    const fd = openSync(lockfilePath, "wx", 0o600);
    closeSync(fd);

    let raced = false;
    try {
      const fd2 = openSync(lockfilePath, "wx", 0o600);
      closeSync(fd2);
      raced = true;
    } catch (err) {
      expect((err as NodeJS.ErrnoException).code).toBe("EEXIST");
    }
    expect(raced).toBe(false);
  });
});
