/**
 * Tests for prompt-time variable construction and ISO→local rendering.
 *
 * Memory consolidation needs the LLM to render absolute dates/times in
 * the operator's local timezone — these helpers are the boundary that
 * crosses from UTC ISO (in the DB) to wall-clock strings (in prompts).
 */

import { afterEach, beforeEach, describe, it, expect } from "vitest";
import {
  buildPromptTimeVars,
  formatIsoAsLocal,
  formatLocalTime,
  formatRelativeTime,
} from "../src/lib/local-time.js";

describe("buildPromptTimeVars", () => {
  it("returns the four standard prompt variables", () => {
    const vars = buildPromptTimeVars(new Date("2026-04-15T13:30:00Z"));
    expect(Object.keys(vars).sort()).toEqual([
      "current_date",
      "current_datetime",
      "timezone",
      "utc_offset",
    ]);
  });

  it("formats current_date as YYYY-MM-DD in local time", () => {
    // Pick a UTC instant that's clearly inside the same day in any tz
    // (mid-morning UTC → still the same calendar date worldwide).
    const vars = buildPromptTimeVars(new Date("2026-04-15T10:00:00Z"));
    expect(vars.current_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Year+month must match — the day may differ at extreme offsets but
    // not for any timezone we'd plausibly run in for this test instant.
    expect(vars.current_date.startsWith("2026-04-")).toBe(true);
  });

  it("formats utc_offset as a signed HH:MM string", () => {
    const vars = buildPromptTimeVars();
    expect(vars.utc_offset).toMatch(/^[+-]\d{2}:\d{2}$/);
  });

  it("includes day-of-week, date, time, and tz in current_datetime", () => {
    const vars = buildPromptTimeVars(new Date("2026-04-15T13:30:00Z"));
    // e.g. "Wednesday 2026-04-15 14:30 BST (UTC+01:00)"
    expect(vars.current_datetime).toMatch(
      /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday) \d{4}-\d{2}-\d{2} \d{2}:\d{2} .+ \(UTC[+-]\d{2}:\d{2}\)$/,
    );
  });
});

describe("formatIsoAsLocal", () => {
  it("renders a local-time string with date, seconds, and tz abbreviation", () => {
    const out = formatIsoAsLocal("2026-04-15T13:30:45Z");
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} .+$/);
  });

  it("returns the input unchanged when it isn't a parseable timestamp", () => {
    expect(formatIsoAsLocal("not a date")).toBe("not a date");
  });
});

describe("formatLocalTime and formatRelativeTime (M58)", () => {
  // Pin the zone so the expected strings are exact. TZ is the OS
  // convention for the host's zone, which is what these helpers render in.
  let originalTz: string | undefined;

  beforeEach(() => {
    originalTz = process.env.TZ;
    process.env.TZ = "Europe/London";
  });

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  const now = new Date("2026-10-15T08:59:00.000Z");

  it("renders a UTC time as the host's local day, date, time and zone", () => {
    expect(formatLocalTime("2026-10-15T08:58:00.000Z")).toBe("Thu 2026-10-15 09:58 BST");
    expect(formatLocalTime("2026-12-15T08:58:00.000Z")).toBe("Tue 2026-12-15 08:58 GMT");
  });

  it("throws on a value that isn't a timestamp", () => {
    expect(() => formatLocalTime("not a date")).toThrow(/not a timestamp/);
    expect(() => formatRelativeTime("not a date", now)).toThrow(/not a timestamp/);
  });

  it("says a run a minute ago was 1 minute ago, not an hour (the Robin case)", () => {
    expect(formatRelativeTime("2026-10-15T08:58:00.000Z", now)).toBe("1 minute ago");
  });

  it("gives future times as 'in …'", () => {
    expect(formatRelativeTime("2026-10-15T09:03:00.000Z", now)).toBe("in 4 minutes");
    expect(formatRelativeTime("2026-10-15T11:59:00.000Z", now)).toBe("in 3 hours");
    expect(formatRelativeTime("2026-10-18T08:59:00.000Z", now)).toBe("in 3 days");
  });

  it("keeps minutes up to two hours rather than rounding to an hour", () => {
    expect(formatRelativeTime("2026-10-15T07:54:00.000Z", now)).toBe("65 minutes ago");
  });

  it("says 'just now' and 'in under a minute' inside a minute either way", () => {
    expect(formatRelativeTime("2026-10-15T08:58:30.000Z", now)).toBe("just now");
    expect(formatRelativeTime("2026-10-15T08:59:00.000Z", now)).toBe("just now");
    expect(formatRelativeTime("2026-10-15T08:59:30.000Z", now)).toBe("in under a minute");
  });
});
