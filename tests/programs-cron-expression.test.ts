import { describe, it, expect } from "vitest";
import {
  validateScheduleExpression,
  computeNextFireTime,
  computeNextFireTimes,
} from "../src/programs/cron-expression.js";

describe("cron schedule utilities", () => {
  // ── Validation ────────────────────────────────────────────────

  describe("validateScheduleExpression", () => {
    it("returns null for a valid 5-field expression", () => {
      expect(validateScheduleExpression("0 6 * * 1-6")).toBeNull();
    });

    it("returns null for a valid every-minute expression", () => {
      expect(validateScheduleExpression("* * * * *")).toBeNull();
    });

    it("returns null for a step expression", () => {
      expect(validateScheduleExpression("*/15 * * * *")).toBeNull();
    });

    it("returns an error string for an invalid expression", () => {
      const err = validateScheduleExpression("not a cron");
      expect(err).toBeTypeOf("string");
      expect(err!.length).toBeGreaterThan(0);
    });

    it("returns an error string for a malformed expression", () => {
      const err = validateScheduleExpression("60 25 32 13 8");
      expect(err).toBeTypeOf("string");
    });
  });

  // ── Next fire time computation ────────────────────────────────

  describe("computeNextFireTime", () => {
    it("computes the next fire time from a fixed reference", () => {
      // "0 6 * * *" = every day at 06:00 UTC
      // Reference: 2026-04-13T05:00:00Z (before 06:00)
      const result = computeNextFireTime("0 6 * * *", "UTC", "2026-04-13T05:00:00Z");
      expect(result.nextFireAt).toBe("2026-04-13T06:00:00.000Z");
      expect(result.nextFireDate).toBeInstanceOf(Date);
    });

    it("advances to the next day if the reference is past today's fire time", () => {
      // Reference: 2026-04-13T07:00:00Z (after 06:00)
      const result = computeNextFireTime("0 6 * * *", "UTC", "2026-04-13T07:00:00Z");
      expect(result.nextFireAt).toBe("2026-04-14T06:00:00.000Z");
    });

    it("respects timezone for fire time computation", () => {
      // "0 6 * * *" at 06:00 in Europe/London
      // In April, Europe/London is BST (UTC+1), so 06:00 BST = 05:00 UTC
      const result = computeNextFireTime(
        "0 6 * * *",
        "Europe/London",
        "2026-04-13T04:00:00.000Z", // 05:00 BST, before 06:00 BST
      );
      expect(result.nextFireAt).toBe("2026-04-13T05:00:00.000Z");
    });

    it("handles day-of-week restrictions", () => {
      // "0 6 * * 1-5" = weekdays only at 06:00 UTC
      // 2026-04-11 is a Saturday
      const result = computeNextFireTime("0 6 * * 1-5", "UTC", "2026-04-11T07:00:00Z");
      // Should skip to Monday 2026-04-13
      expect(result.nextFireAt).toBe("2026-04-13T06:00:00.000Z");
    });

    it("handles step expressions", () => {
      // "*/15 * * * *" = every 15 minutes
      const result = computeNextFireTime("*/15 * * * *", "UTC", "2026-04-13T10:07:00Z");
      expect(result.nextFireAt).toBe("2026-04-13T10:15:00.000Z");
    });

    it("throws on an invalid expression", () => {
      expect(() => computeNextFireTime("invalid", "UTC")).toThrow();
    });

    it("returns an ISO-8601 string in the result", () => {
      const result = computeNextFireTime("0 0 * * *", "UTC", "2026-04-13T00:00:01Z");
      expect(result.nextFireAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });
  });

  // ── Multiple fire times ───────────────────────────────────────

  describe("computeNextFireTimes", () => {
    it("returns the requested number of fire times", () => {
      const results = computeNextFireTimes("0 6 * * *", "UTC", 5, "2026-04-13T00:00:00Z");
      expect(results).toHaveLength(5);
    });

    it("returns fire times in ascending order", () => {
      const results = computeNextFireTimes("0 6 * * *", "UTC", 3, "2026-04-13T00:00:00Z");
      for (let i = 1; i < results.length; i++) {
        expect(results[i].nextFireDate.getTime()).toBeGreaterThan(
          results[i - 1].nextFireDate.getTime(),
        );
      }
    });

    it("skips restricted days correctly over multiple firings", () => {
      // "0 6 * * 1-6" = every day except Sunday
      const results = computeNextFireTimes("0 6 * * 1-6", "UTC", 7, "2026-04-13T07:00:00Z");
      // 2026-04-13 is a Monday. Starting after 07:00, next is Tue 14, Wed 15, etc.
      // Sunday 2026-04-19 should be skipped.
      const days = results.map((r) => r.nextFireDate.getUTCDay());
      expect(days).not.toContain(0); // 0 = Sunday
    });
  });
});
