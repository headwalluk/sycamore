import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireProcessLock, isProcessLockHeld } from "../src/lib/process-lock.js";

describe("acquireProcessLock", () => {
  let tmpRoot: string;
  let lockPath: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-lock-"));
    lockPath = join(tmpRoot, "test.lock");
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe("try-once (the dream's posture)", () => {
    it("acquires a free lock and writes its metadata", async () => {
      const release = await acquireProcessLock(lockPath, { holder: "dream" });
      expect(release).not.toBeNull();
      expect(existsSync(lockPath)).toBe(true);

      const meta = JSON.parse(readFileSync(lockPath, "utf-8"));
      expect(meta.holder).toBe("dream");
      expect(meta.pid).toBe(process.pid);
      expect(typeof meta.since).toBe("string");
    });

    it("removes the lockfile on release", async () => {
      const release = await acquireProcessLock(lockPath, { holder: "dream" });
      release?.();
      expect(existsSync(lockPath)).toBe(false);
    });

    it("returns null immediately when the lock is already held", async () => {
      const first = await acquireProcessLock(lockPath, { holder: "dream" });
      expect(first).not.toBeNull();

      const second = await acquireProcessLock(lockPath, { holder: "housekeeping" });
      expect(second).toBeNull();
      // The first holder's lock is untouched.
      expect(existsSync(lockPath)).toBe(true);
    });

    it("mutually excludes against a metadata-less (dream-style) lockfile", async () => {
      // The dream writes an empty lockfile; a try-once acquirer must still see
      // it as held via O_EXCL.
      writeFileSync(lockPath, "");
      const result = await acquireProcessLock(lockPath, { holder: "housekeeping" });
      expect(result).toBeNull();
    });
  });

  describe("wait-then-run (housekeeping's posture)", () => {
    it("waits for the holder to release, then acquires", async () => {
      const holder = await acquireProcessLock(lockPath, { holder: "dream" });
      expect(holder).not.toBeNull();

      // Release the lock shortly after the waiter starts polling.
      setTimeout(() => holder?.(), 40);

      const waiter = await acquireProcessLock(lockPath, {
        holder: "housekeeping",
        waitMs: 2000,
        pollMs: 10,
      });
      expect(waiter).not.toBeNull();

      const meta = JSON.parse(readFileSync(lockPath, "utf-8"));
      expect(meta.holder).toBe("housekeeping");
    });

    it("gives up and returns null when the wait budget elapses", async () => {
      const holder = await acquireProcessLock(lockPath, { holder: "dream" });
      expect(holder).not.toBeNull();

      const waiter = await acquireProcessLock(lockPath, {
        holder: "housekeeping",
        waitMs: 60,
        pollMs: 10,
      });
      expect(waiter).toBeNull();
    });
  });

  describe("stale reclaim", () => {
    it("reclaims a held lock older than staleMs (via metadata `since`)", async () => {
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      writeFileSync(lockPath, JSON.stringify({ holder: "dream", pid: 999999, since: anHourAgo }));

      const result = await acquireProcessLock(lockPath, {
        holder: "housekeeping",
        staleMs: 1000, // 1s ceiling — the hour-old lock is stale
      });
      expect(result).not.toBeNull();

      const meta = JSON.parse(readFileSync(lockPath, "utf-8"));
      expect(meta.holder).toBe("housekeeping");
    });

    it("reclaims a metadata-less stale lock via its mtime", async () => {
      // A crashed dream leaves an empty lockfile. Backdate its mtime an hour.
      writeFileSync(lockPath, "");
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      utimesSync(lockPath, anHourAgo, anHourAgo);

      const result = await acquireProcessLock(lockPath, {
        holder: "housekeeping",
        staleMs: 1000,
      });
      expect(result).not.toBeNull();
    });

    it("does NOT reclaim an old lock whose holder process is still running", async () => {
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const liveHolder = { holder: "dream", pid: process.pid, since: anHourAgo };
      writeFileSync(lockPath, JSON.stringify(liveHolder));

      const result = await acquireProcessLock(lockPath, {
        holder: "housekeeping",
        staleMs: 1000,
        waitMs: 50,
        pollMs: 10,
      });
      expect(result).toBeNull();
      expect(JSON.parse(readFileSync(lockPath, "utf-8"))).toEqual(liveHolder);
    });

    it("reclaims an old lock once its holder process has exited", async () => {
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      writeFileSync(
        lockPath,
        JSON.stringify({ holder: "dream", pid: exited.pid, since: anHourAgo }),
      );

      const result = await acquireProcessLock(lockPath, { holder: "housekeeping", staleMs: 1000 });
      expect(result).not.toBeNull();
      expect(JSON.parse(readFileSync(lockPath, "utf-8")).holder).toBe("housekeeping");
    });

    it("lets only one of two waiters reclaim the same stale lock", async () => {
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      writeFileSync(
        lockPath,
        JSON.stringify({ holder: "dream", pid: exited.pid, since: anHourAgo }),
      );

      const results = await Promise.all([
        acquireProcessLock(lockPath, { holder: "first", staleMs: 1000 }),
        acquireProcessLock(lockPath, { holder: "second", staleMs: 1000 }),
      ]);
      expect(results.filter((release) => release !== null)).toHaveLength(1);
      expect(readdirSync(tmpRoot)).toEqual(["test.lock"]);
    });

    it("does NOT reclaim a fresh lock, even with staleMs set", async () => {
      const holder = await acquireProcessLock(lockPath, { holder: "dream" });
      expect(holder).not.toBeNull();

      const result = await acquireProcessLock(lockPath, {
        holder: "housekeeping",
        staleMs: 60_000, // 1 min — the just-taken lock is well within it
        waitMs: 0,
      });
      expect(result).toBeNull();
    });
  });

  describe("ownership-checked release", () => {
    it("does not delete the lock if it has been reclaimed by someone else", async () => {
      const release = await acquireProcessLock(lockPath, { holder: "housekeeping" });
      expect(release).not.toBeNull();

      // Simulate another process reclaiming our (notionally stale) lock.
      writeFileSync(
        lockPath,
        JSON.stringify({ holder: "dream", pid: 4242, since: new Date().toISOString() }),
      );

      release?.();

      // Our release must not have removed the new holder's lock.
      expect(existsSync(lockPath)).toBe(true);
      const meta = JSON.parse(readFileSync(lockPath, "utf-8"));
      expect(meta.holder).toBe("dream");
    });
  });
});

describe("isProcessLockHeld", () => {
  const STALE_MS = 30 * 60 * 1000;
  let tmpRoot: string;
  let lockPath: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-lock-held-"));
    lockPath = join(tmpRoot, "test.lock");
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("is false when there's no lockfile", () => {
    expect(isProcessLockHeld(lockPath, STALE_MS)).toBe(false);
  });

  it("is true while a holder has the lock, and false after release", async () => {
    const release = await acquireProcessLock(lockPath, { holder: "housekeeping" });
    expect(isProcessLockHeld(lockPath, STALE_MS)).toBe(true);
    release?.();
    expect(isProcessLockHeld(lockPath, STALE_MS)).toBe(false);
  });

  it("sees a metadata-less (dream-style) lockfile as held", () => {
    writeFileSync(lockPath, "");
    expect(isProcessLockHeld(lockPath, STALE_MS)).toBe(true);
  });

  it("treats a lock older than staleMs as not held, and leaves the file alone", () => {
    writeFileSync(lockPath, "");
    const anHourAgo = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(lockPath, anHourAgo, anHourAgo);
    expect(isProcessLockHeld(lockPath, STALE_MS)).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("treats an old lock as held while its holder process is running", () => {
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    writeFileSync(
      lockPath,
      JSON.stringify({ holder: "dream", pid: process.pid, since: anHourAgo }),
    );
    expect(isProcessLockHeld(lockPath, STALE_MS)).toBe(true);
  });
});
