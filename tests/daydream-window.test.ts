import { describe, it, expect } from "vitest";
import {
  assertPeriodsDoNotOverlap,
  findDaydreamPeriod,
  isInsideWindow,
  parseDaydreamWindow,
  readLocalClock,
  type DaydreamPeriod,
} from "../src/daydream/window.js";
import { parseTomlConfig, resolveDaydreamPeriods } from "../src/config/toml.js";

function period(windowText: string, idleMinutes = 10, minGapMinutes = 30): DaydreamPeriod {
  return { window: parseDaydreamWindow(windowText), windowText, idleMinutes, minGapMinutes };
}

describe("daydream window (M50.1)", () => {
  it("parses a daytime window into minutes past midnight", () => {
    expect(parseDaydreamWindow("09:00-21:00")).toEqual({ startMinute: 540, endMinute: 1260 });
  });

  it("accepts 24:00 as an end, and a window that crosses midnight", () => {
    expect(parseDaydreamWindow("00:00-24:00")).toEqual({ startMinute: 0, endMinute: 1440 });
    expect(parseDaydreamWindow("21:00-05:00")).toEqual({ startMinute: 1260, endMinute: 300 });
  });

  it("refuses malformed, out-of-range and empty windows", () => {
    expect(() => parseDaydreamWindow("9-21")).toThrow(/must look like/);
    expect(() => parseDaydreamWindow("09:00 to 21:00")).toThrow(/must look like/);
    expect(() => parseDaydreamWindow("25:00-26:00")).toThrow(/start time/);
    expect(() => parseDaydreamWindow("09:00-21:60")).toThrow(/end time/);
    expect(() => parseDaydreamWindow("24:00-09:00")).toThrow(/start time/);
    expect(() => parseDaydreamWindow("09:00-09:00")).toThrow(/empty/);
  });

  it("the end of a window is exclusive", () => {
    const window = parseDaydreamWindow("09:00-21:00");
    expect(isInsideWindow(window, 539)).toBe(false);
    expect(isInsideWindow(window, 540)).toBe(true);
    expect(isInsideWindow(window, 1259)).toBe(true);
    expect(isInsideWindow(window, 1260)).toBe(false);
  });

  it("a window that crosses midnight covers both sides of it", () => {
    const window = parseDaydreamWindow("21:00-05:00");
    expect(isInsideWindow(window, 23 * 60)).toBe(true);
    expect(isInsideWindow(window, 2 * 60)).toBe(true);
    expect(isInsideWindow(window, 12 * 60)).toBe(false);
  });

  it("reads an instant on the agent-local clock, including summer time", () => {
    // 2026-09-28 is BST (UTC+1): 23:30 UTC is 00:30 the next day in London.
    expect(readLocalClock("2026-09-28T23:30:00.000Z", "Europe/London")).toEqual({
      dateKey: "2026-09-29",
      minuteOfDay: 30,
    });
    expect(readLocalClock("2026-09-28T23:30:00.000Z", "UTC")).toEqual({
      dateKey: "2026-09-28",
      minuteOfDay: 23 * 60 + 30,
    });
  });
});

describe("[daydream] config (M50.1)", () => {
  it("parses every key", () => {
    const result = parseTomlConfig(`
[daydream]
enabled = true
idle_minutes = 30
min_gap_minutes = 90
max_per_day = 4
window = "17:00-18:30"
`);
    expect(result.daydream).toEqual({
      enabled: true,
      idle_minutes: 30,
      min_gap_minutes: 90,
      max_per_day: 4,
      window: "17:00-18:30",
    });
  });

  it("an absent section is empty, so every default applies", () => {
    expect(parseTomlConfig("").daydream).toEqual({});
  });

  it("fails loudly on a bad value", () => {
    expect(() => parseTomlConfig(`[daydream]\nenabled = "yes"`)).toThrow(/enabled/);
    expect(() => parseTomlConfig(`[daydream]\nmax_per_day = 0`)).toThrow(/max_per_day/);
    expect(() => parseTomlConfig(`[daydream]\nidle_minutes = 2.5`)).toThrow(/idle_minutes/);
    expect(() => parseTomlConfig(`[daydream]\nwindow = "evenings"`)).toThrow(/window/);
    expect(() => parseTomlConfig(`[daydream]\nwindow = 9`)).toThrow(/window/);
  });
});

describe("daydream periods (M50.2)", () => {
  const periods = [period("06:00-08:30"), period("08:30-17:30"), period("17:30-21:30")];

  it("finds the period a minute falls in, with the end of one being the start of the next", () => {
    expect(findDaydreamPeriod(periods, 6 * 60)?.windowText).toBe("06:00-08:30");
    expect(findDaydreamPeriod(periods, 8 * 60 + 29)?.windowText).toBe("06:00-08:30");
    expect(findDaydreamPeriod(periods, 8 * 60 + 30)?.windowText).toBe("08:30-17:30");
    expect(findDaydreamPeriod(periods, 21 * 60 + 29)?.windowText).toBe("17:30-21:30");
  });

  it("finds no period outside all of them", () => {
    expect(findDaydreamPeriod(periods, 5 * 60 + 59)).toBeNull();
    expect(findDaydreamPeriod(periods, 21 * 60 + 30)).toBeNull();
    expect(findDaydreamPeriod(periods, 0)).toBeNull();
  });

  it("finds a period that crosses midnight on both sides of it", () => {
    const night = [period("22:00-02:00"), period("12:00-13:00")];
    expect(findDaydreamPeriod(night, 23 * 60)?.windowText).toBe("22:00-02:00");
    expect(findDaydreamPeriod(night, 60)?.windowText).toBe("22:00-02:00");
    expect(findDaydreamPeriod(night, 2 * 60)).toBeNull();
  });

  it("accepts periods that touch but don't overlap", () => {
    expect(() => assertPeriodsDoNotOverlap(periods)).not.toThrow();
    expect(() =>
      assertPeriodsDoNotOverlap([period("21:00-03:00"), period("03:00-21:00")]),
    ).not.toThrow();
  });

  it("refuses overlapping periods, naming both and the first shared minute", () => {
    expect(() => assertPeriodsDoNotOverlap([period("06:00-09:00"), period("08:30-17:30")])).toThrow(
      /"06:00-09:00" and "08:30-17:30" overlap at 08:30/,
    );
  });

  it("refuses overlaps across midnight", () => {
    expect(() => assertPeriodsDoNotOverlap([period("22:00-02:00"), period("01:00-05:00")])).toThrow(
      /overlap at 01:00/,
    );
  });
});

describe("[[daydream.periods]] config (M50.2)", () => {
  const PERIODS_TOML = `
[daydream]
enabled = true
max_per_day = 20

[[daydream.periods]]
window = "06:00-08:30"
idle_minutes = 10
min_gap_minutes = 30

[[daydream.periods]]
window = "08:30-17:30"
idle_minutes = 20
min_gap_minutes = 60
`;

  it("parses several periods", () => {
    expect(parseTomlConfig(PERIODS_TOML).daydream).toEqual({
      enabled: true,
      max_per_day: 20,
      periods: [
        { window: "06:00-08:30", idle_minutes: 10, min_gap_minutes: 30 },
        { window: "08:30-17:30", idle_minutes: 20, min_gap_minutes: 60 },
      ],
    });
  });

  it("resolves periods into the timer's typed periods", () => {
    const resolved = resolveDaydreamPeriods(parseTomlConfig(PERIODS_TOML).daydream);
    expect(resolved).toEqual([
      {
        window: { startMinute: 360, endMinute: 510 },
        windowText: "06:00-08:30",
        idleMinutes: 10,
        minGapMinutes: 30,
      },
      {
        window: { startMinute: 510, endMinute: 1050 },
        windowText: "08:30-17:30",
        idleMinutes: 20,
        minGapMinutes: 60,
      },
    ]);
  });

  it("resolves the flat keys into one period, as before M50.2", () => {
    const flat = parseTomlConfig(`[daydream]\nwindow = "17:00-18:30"\nidle_minutes = 30`);
    expect(resolveDaydreamPeriods(flat.daydream)).toEqual([
      {
        window: { startMinute: 1020, endMinute: 1110 },
        windowText: "17:00-18:30",
        idleMinutes: 30,
        minGapMinutes: 60,
      },
    ]);
  });

  it("resolves an absent section into the default single period", () => {
    expect(resolveDaydreamPeriods(parseTomlConfig("").daydream)).toEqual([
      {
        window: { startMinute: 540, endMinute: 1260 },
        windowText: "09:00-21:00",
        idleMinutes: 20,
        minGapMinutes: 60,
      },
    ]);
  });

  it("refuses periods mixed with any of the flat window keys", () => {
    for (const flatKey of ['window = "09:00-21:00"', "idle_minutes = 20", "min_gap_minutes = 60"]) {
      const mixed = PERIODS_TOML.replace("max_per_day = 20", `max_per_day = 20\n${flatKey}`);
      expect(() => parseTomlConfig(mixed)).toThrow(/sets both periods and/);
    }
  });

  it("refuses a period with a missing key", () => {
    const toml = `[[daydream.periods]]\nwindow = "06:00-08:30"\nidle_minutes = 10`;
    expect(() => parseTomlConfig(toml)).toThrow(/#1 is missing min_gap_minutes/);
  });

  it("refuses a period with an unknown key", () => {
    const toml = `[[daydream.periods]]\nwindow = "06:00-08:30"\nidle_minutes = 10\nmin_gap_minutes = 30\nmax_per_day = 3`;
    expect(() => parseTomlConfig(toml)).toThrow(/#1 has unknown key\(s\): max_per_day/);
  });

  it("refuses a period with a bad window or count", () => {
    const withWindow = (window: string): string =>
      `[[daydream.periods]]\nwindow = "${window}"\nidle_minutes = 10\nmin_gap_minutes = 30`;
    expect(() => parseTomlConfig(withWindow("mornings"))).toThrow(/#1 window is invalid/);
    expect(() => parseTomlConfig(withWindow("08:00-08:00"))).toThrow(/empty/);
    const zeroGap = `[[daydream.periods]]\nwindow = "06:00-08:30"\nidle_minutes = 10\nmin_gap_minutes = 0`;
    expect(() => parseTomlConfig(zeroGap)).toThrow(/#1 min_gap_minutes must be a positive integer/);
  });

  it("refuses overlapping periods", () => {
    const overlapping = PERIODS_TOML.replace('window = "08:30-17:30"', 'window = "08:00-17:30"');
    expect(() => parseTomlConfig(overlapping)).toThrow(/overlap at 08:00/);
  });

  it("refuses an empty periods list and a periods value that isn't a list of tables", () => {
    expect(() => parseTomlConfig(`[daydream]\nperiods = []`)).toThrow(/periods is empty/);
    expect(() => parseTomlConfig(`[daydream]\nperiods = "06:00-08:30"`)).toThrow(/array of tables/);
    expect(() => parseTomlConfig(`[daydream]\nperiods = [1]`)).toThrow(/#1 must be a table/);
  });

  it("refuses an unknown key in [daydream], such as a misspelt periods", () => {
    expect(() => parseTomlConfig(`[[daydream.period]]\nwindow = "06:00-08:30"`)).toThrow(
      /\[daydream\] has unknown key\(s\): period/,
    );
  });
});
