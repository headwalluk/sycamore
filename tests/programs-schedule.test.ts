import { describe, it, expect } from "vitest";
import { addSeconds, computeNextRunAt } from "../src/programs/schedule.js";

describe("program schedule math", () => {
  it("addSeconds advances an ISO timestamp", () => {
    expect(addSeconds("2026-06-26T12:00:00.000Z", 3600)).toBe("2026-06-26T13:00:00.000Z");
  });

  it("interval reschedules finish + gap", () => {
    expect(
      computeNextRunAt({ kind: "interval", intervalSeconds: 900 }, "2026-06-26T12:00:00.000Z"),
    ).toBe("2026-06-26T12:15:00.000Z");
  });

  it("once has no next run (terminal)", () => {
    expect(
      computeNextRunAt(
        { kind: "once", runAt: "2026-07-01T09:00:00.000Z" },
        "2026-06-26T12:00:00.000Z",
      ),
    ).toBeNull();
  });

  it("cron reschedules to the next wall-clock match after finishing", () => {
    // 07:00 UTC daily; finishing at 08:00 → next is tomorrow 07:00.
    expect(
      computeNextRunAt(
        { kind: "cron", cronExpression: "0 7 * * *", timezone: "UTC" },
        "2026-06-26T08:00:00.000Z",
      ),
    ).toBe("2026-06-27T07:00:00.000Z");
  });

  it("cron overrun skips the missed fire", () => {
    // every 5 min; a run that finishes at 12:08 next fires at 12:10 (12:05 skipped).
    expect(
      computeNextRunAt(
        { kind: "cron", cronExpression: "*/5 * * * *", timezone: "UTC" },
        "2026-06-26T12:08:00.000Z",
      ),
    ).toBe("2026-06-26T12:10:00.000Z");
  });
});
