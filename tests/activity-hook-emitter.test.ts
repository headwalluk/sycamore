/**
 * Tests for the activity hook consumer (M39) — spawns an operator
 * script fire-and-forget with the event name as argv and the signal
 * JSON on stdin. See src/activity/hook-emitter.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityTracker, type TurnParams } from "../src/activity/tracker.js";
import { attachHookEmitter } from "../src/activity/hook-emitter.js";
import { log } from "../src/lib/log.js";

const PARAMS: TurnParams = {
  flow: "conversation",
  model: "haiku",
  contact: "Sam",
  trigger: "human",
  conversationId: "conv-1",
};

async function waitForFile(path: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${path}`);
}

describe("attachHookEmitter", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-hook-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs the hook with the event name as argv and the signal JSON on stdin", async () => {
    // Script writes stdin to a file named after the event ($1).
    const script = join(dir, "hook.sh");
    writeFileSync(script, `#!/bin/sh\ncat > "${dir}/$1.json"\n`, { mode: 0o755 });

    const tracker = new ActivityTracker();
    attachHookEmitter(tracker, { command: script, timeoutMs: 4000 });

    tracker.beginTurn(PARAMS).end("completed");

    // busy → turn.start → turn.end → idle each invoke the hook once.
    await waitForFile(join(dir, "turn.start.json"));
    await waitForFile(join(dir, "activity.busy.json"));
    await waitForFile(join(dir, "turn.end.json"));
    await waitForFile(join(dir, "activity.idle.json"));

    const start = JSON.parse(readFileSync(join(dir, "turn.start.json"), "utf8"));
    expect(start.event).toBe("turn.start");
    expect(start.turn).toMatchObject({ flow: "conversation", model: "haiku", contact: "Sam" });

    const end = JSON.parse(readFileSync(join(dir, "turn.end.json"), "utf8"));
    expect(end.event).toBe("turn.end");
    expect(end.turn.outcome).toBe("completed");
  });

  it("does not throw and logs a warning when the hook command does not exist", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const tracker = new ActivityTracker();
    attachHookEmitter(tracker, { command: join(dir, "does-not-exist"), timeoutMs: 4000 });

    // Must not throw synchronously.
    expect(() => tracker.beginTurn(PARAMS).end()).not.toThrow();

    // The async spawn 'error' (ENOENT) is logged.
    await vi.waitFor(() => {
      const called = warn.mock.calls.some((c) =>
        String(c[0]).includes("activity hook: failed to run"),
      );
      expect(called).toBe(true);
    });
    warn.mockRestore();
  });
});
