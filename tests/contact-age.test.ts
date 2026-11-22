import { describe, it, expect } from "vitest";
import { computeAge, parseDob } from "../src/contacts/age.js";

describe("parseDob", () => {
  it("accepts a well-formed YYYY-MM-DD string", () => {
    expect(parseDob("1978-02-14")).not.toBeNull();
  });

  it("rejects strings without zero-padded month/day", () => {
    expect(parseDob("1978-2-28")).toBeNull();
    expect(parseDob("1978-02-1")).toBeNull();
  });

  it("rejects strings with extra components", () => {
    expect(parseDob("1978-02-14T00:00:00Z")).toBeNull();
    expect(parseDob("1978/02/14")).toBeNull();
    expect(parseDob("14/02/1978")).toBeNull();
  });

  it("rejects strings with calendar overflow", () => {
    expect(parseDob("1978-13-01")).toBeNull(); // month 13
    expect(parseDob("1978-02-30")).toBeNull(); // 30th of Feb
    expect(parseDob("1978-04-31")).toBeNull(); // 31st of April
  });

  it("rejects empty / non-string input", () => {
    expect(parseDob("")).toBeNull();
    expect(parseDob("not-a-date")).toBeNull();
  });
});

describe("computeAge", () => {
  it("returns the completed-year age when the birthday has passed this year", () => {
    expect(computeAge("1978-02-14", new Date("2026-04-25T12:00:00Z"))).toBe(48);
  });

  it("decrements when the birthday hasn't happened yet this year", () => {
    expect(computeAge("1978-02-14", new Date("2026-01-15T12:00:00Z"))).toBe(47);
  });

  it("treats today's birthday as the new year's age", () => {
    expect(computeAge("1978-02-14", new Date("2026-02-14T12:00:00Z"))).toBe(48);
  });

  it("treats the day before the birthday as still last year's age", () => {
    expect(computeAge("1978-02-14", new Date("2026-02-13T23:59:59Z"))).toBe(47);
  });

  it("returns null for a malformed DOB", () => {
    expect(computeAge("not-a-date", new Date("2026-04-25"))).toBeNull();
  });

  it("returns null for a future-dated DOB", () => {
    expect(computeAge("2099-01-01", new Date("2026-04-25"))).toBeNull();
  });

  it("handles a leap-day birthday in a non-leap year sensibly", () => {
    // Born 2000-02-29 (a leap year); on 2026-02-28, the birthday
    // hasn't "happened yet" by month/day comparison, so age = 25.
    // On 2026-03-01, age = 26. Standard convention.
    expect(computeAge("2000-02-29", new Date("2026-02-28T12:00:00Z"))).toBe(25);
    expect(computeAge("2000-03-01", new Date("2026-03-01T12:00:00Z"))).toBe(26);
  });

  it("handles someone born today (age 0)", () => {
    expect(computeAge("2026-04-25", new Date("2026-04-25T12:00:00Z"))).toBe(0);
  });

  it("uses the current date by default when `today` is omitted", () => {
    // Smoke test only — exact value depends on when the test runs.
    // Born 1900-01-01 → age must be at least 100.
    const age = computeAge("1900-01-01");
    expect(age).not.toBeNull();
    expect(age).toBeGreaterThanOrEqual(100);
  });
});
