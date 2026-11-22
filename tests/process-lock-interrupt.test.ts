import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { acquireProcessLock, releaseOnInterrupt } from "../src/lib/process-lock.js";

const PROCESS_LOCK_MODULE = resolve("src/lib/process-lock.ts");
const HELD_MARKER = "held";
/** A cold tsx start on a Raspberry Pi. */
const CHILD_TIMEOUT_MS = 30_000;

interface ChildOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/**
 * Run a child that takes the lock, says so, then waits. Send it `signal`
 * once it holds the lock, and report how it ended.
 */
function interruptChildHoldingLock(
  scriptPath: string,
  lockPath: string,
  hasOwnSigintListener: boolean,
  signal: NodeJS.Signals,
): Promise<ChildOutcome> {
  const ownListener = hasOwnSigintListener
    ? `process.on("SIGINT", () => setTimeout(() => process.exit(0), 50));`
    : "";
  writeFileSync(
    scriptPath,
    `import { acquireProcessLock, releaseOnInterrupt } from ${JSON.stringify(PROCESS_LOCK_MODULE)};
${ownListener}
const release = await acquireProcessLock(${JSON.stringify(lockPath)}, { holder: "test" });
if (!release) process.exit(2);
process.stdout.write(${JSON.stringify(HELD_MARKER)});
setInterval(() => {}, 1000);
`,
  );

  return new Promise((resolveOutcome, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", scriptPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("child never took the lock"));
    }, CHILD_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes(HELD_MARKER)) child.kill(signal);
    });
    child.on("exit", (code, exitSignal) => {
      clearTimeout(timer);
      resolveOutcome({ code, signal: exitSignal });
    });
  });
}

describe("process lock and interrupts", () => {
  let tmpRoot: string;
  let lockPath: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-lock-interrupt-"));
    lockPath = join(tmpRoot, "test.lock");
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it(
    "a Ctrl-C releases the lock and the process still dies of SIGINT",
    async () => {
      const outcome = await interruptChildHoldingLock(
        join(tmpRoot, "child.mjs"),
        lockPath,
        false,
        "SIGINT",
      );
      expect(outcome.signal).toBe("SIGINT");
      expect(existsSync(lockPath)).toBe(false);
    },
    CHILD_TIMEOUT_MS,
  );

  it(
    "a SIGTERM releases the lock too",
    async () => {
      const outcome = await interruptChildHoldingLock(
        join(tmpRoot, "child.mjs"),
        lockPath,
        false,
        "SIGTERM",
      );
      expect(outcome.signal).toBe("SIGTERM");
      expect(existsSync(lockPath)).toBe(false);
    },
    CHILD_TIMEOUT_MS,
  );

  it(
    "a process with its own SIGINT shutdown keeps control, and the lock goes when it exits",
    async () => {
      const outcome = await interruptChildHoldingLock(
        join(tmpRoot, "child.mjs"),
        lockPath,
        true,
        "SIGINT",
      );
      expect(outcome).toEqual({ code: 0, signal: null });
      expect(existsSync(lockPath)).toBe(false);
    },
    CHILD_TIMEOUT_MS,
  );

  it("listens for interrupts only while a lock is held", async () => {
    const before = process.listenerCount("SIGINT");
    const release = await acquireProcessLock(lockPath, { holder: "test" });
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    release?.();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("calls a wrapped release only once", () => {
    let calls = 0;
    const release = releaseOnInterrupt(() => {
      calls += 1;
    });
    release();
    release();
    expect(calls).toBe(1);
  });
});
