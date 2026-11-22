/**
 * How a program's next run reads (M58): a past `next_run_at` means
 * "running now", "due now" or "overdue by …" depending on whether a run is
 * in progress and how far past due it is.
 */

import { describe, it, expect } from "vitest";
import { describeNextRun, NEXT_RUN_DUE_GRACE_MINUTES } from "../src/programs/run-times.js";

const now = new Date("2026-10-15T09:00:00.000Z");

function minutesFromNow(minutes: number): string {
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

describe("describeNextRun", () => {
  it("returns null when nothing is scheduled", () => {
    expect(describeNextRun(null, null, now)).toBeNull();
  });

  it("gives a future run as 'in …'", () => {
    expect(describeNextRun(minutesFromNow(4), null, now)).toBe("in 4 minutes");
  });

  it("says 'running now' for a past next run while a run is in progress", () => {
    expect(describeNextRun(minutesFromNow(-10), minutesFromNow(-10), now)).toBe("running now");
  });

  it("says 'due now' for a run just past due that the scheduler hasn't picked up yet", () => {
    expect(describeNextRun(minutesFromNow(-1), null, now)).toBe("due now");
    expect(describeNextRun(minutesFromNow(0), null, now)).toBe("due now");
  });

  it("says 'overdue by …' once past the grace period without starting", () => {
    expect(describeNextRun(minutesFromNow(-NEXT_RUN_DUE_GRACE_MINUTES), null, now)).toBe(
      "overdue by 2 minutes",
    );
    expect(describeNextRun(minutesFromNow(-6), null, now)).toBe("overdue by 6 minutes");
    expect(describeNextRun(minutesFromNow(-180), null, now)).toBe("overdue by 3 hours");
  });
});
