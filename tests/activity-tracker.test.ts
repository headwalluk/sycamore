/**
 * Tests for the ActivityTracker (M39) — the in-flight turn counter and
 * the busy/idle edge derivation. See src/activity/tracker.ts.
 */

import { describe, it, expect } from "vitest";
import {
  ActivityTracker,
  ACTIVITY_SIGNAL_EVENT,
  type ActivitySignal,
  type TurnParams,
} from "../src/activity/tracker.js";

function collect(tracker: ActivityTracker): ActivitySignal[] {
  const signals: ActivitySignal[] = [];
  tracker.on(ACTIVITY_SIGNAL_EVENT, (s: ActivitySignal) => signals.push(s));
  return signals;
}

const PARAMS: TurnParams = {
  flow: "conversation",
  model: "haiku",
  contact: "Sam",
  trigger: "human",
  conversationId: "conv-1",
  turnId: "turn-1",
};

describe("ActivityTracker", () => {
  it("emits activity.busy then turn.start on idle → working", () => {
    const tracker = new ActivityTracker();
    const signals = collect(tracker);

    tracker.beginTurn(PARAMS);

    expect(signals.map((s) => s.event)).toEqual(["activity.busy", "turn.start"]);
    expect(signals[0].inFlight).toBe(1);
    expect(signals[1].inFlight).toBe(1);
    expect(tracker.activeTurns).toBe(1);
  });

  it("emits turn.end then activity.idle on working → idle", () => {
    const tracker = new ActivityTracker();
    const handle = tracker.beginTurn(PARAMS);
    const signals = collect(tracker);

    handle.end("completed");

    expect(signals.map((s) => s.event)).toEqual(["turn.end", "activity.idle"]);
    expect(signals[1].inFlight).toBe(0);
    expect(tracker.activeTurns).toBe(0);
  });

  it("does not re-emit busy/idle for overlapping turns — only on the edges", () => {
    const tracker = new ActivityTracker();
    const signals = collect(tracker);

    const a = tracker.beginTurn({ ...PARAMS, turnId: "a" }); // busy + start
    const b = tracker.beginTurn({ ...PARAMS, turnId: "b" }); // start only (1→2)
    expect(tracker.activeTurns).toBe(2);

    a.end(); // turn.end only (2→1, no idle)
    expect(tracker.activeTurns).toBe(1);
    b.end(); // turn.end + idle (1→0)

    expect(signals.map((s) => s.event)).toEqual([
      "activity.busy",
      "turn.start",
      "turn.start",
      "turn.end",
      "turn.end",
      "activity.idle",
    ]);
    // Exactly one busy and one idle across the whole overlap.
    expect(signals.filter((s) => s.event === "activity.busy")).toHaveLength(1);
    expect(signals.filter((s) => s.event === "activity.idle")).toHaveLength(1);
  });

  it("carries turn params on turn.start and outcome + duration on turn.end", () => {
    const tracker = new ActivityTracker();
    const signals = collect(tracker);

    const handle = tracker.beginTurn(PARAMS);
    handle.end("stuck");

    const start = signals.find((s) => s.event === "turn.start");
    expect(start?.turn).toMatchObject({
      flow: "conversation",
      model: "haiku",
      contact: "Sam",
      trigger: "human",
      conversationId: "conv-1",
      turnId: "turn-1",
    });

    const end = signals.find((s) => s.event === "turn.end");
    expect(end?.turn?.outcome).toBe("stuck");
    expect(typeof end?.turn?.durationMs).toBe("number");
    expect(end?.turn?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("treats a second end() as a no-op (no double-decrement, no extra signals)", () => {
    const tracker = new ActivityTracker();
    const handle = tracker.beginTurn(PARAMS);
    const signals = collect(tracker);

    handle.end();
    handle.end(); // should do nothing

    expect(signals.map((s) => s.event)).toEqual(["turn.end", "activity.idle"]);
    expect(tracker.activeTurns).toBe(0);
  });

  it("allows a null contact (self / cron / system turns)", () => {
    const tracker = new ActivityTracker();
    const signals = collect(tracker);

    tracker.beginTurn({ flow: "task", model: "fast", contact: null, trigger: "cron" });

    const start = signals.find((s) => s.event === "turn.start");
    expect(start?.turn?.contact).toBeNull();
    expect(start?.turn?.flow).toBe("task");
  });

  it("stamps every signal with an ISO timestamp", () => {
    const tracker = new ActivityTracker();
    const signals = collect(tracker);
    tracker.beginTurn(PARAMS).end();
    for (const s of signals) {
      expect(s.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });
});
