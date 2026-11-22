/**
 * Tests for the project logger's formatter.
 *
 * The formatter emits local wall-clock time with a timezone abbreviation
 * so operators in any timezone read the same clock the rest of the CLI
 * uses. UTC ISO stays the on-disk representation; localisation is at
 * the human-output boundary only.
 *
 * Vitest runs with LOG_LEVEL=error (see vitest.config.ts) so these tests
 * drive the formatter via `log.error()` and capture `process.stderr`
 * rather than poking the level threshold.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

describe("log formatter", () => {
  let stderrWrites: string[];

  beforeEach(() => {
    stderrWrites = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrWrites.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits timestamp, level, message, and context in the expected format", async () => {
    const { log } = await import("../src/lib/log.js");
    log.error("hello world", { port: 3000 });

    expect(stderrWrites).toHaveLength(1);
    const line = stderrWrites[0];

    // Format: "YYYY-MM-DD HH:MM:SS.mmm <TZ> [LEVEL] message key=value\n"
    expect(line).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \S+ \[ERROR\] hello world port=3000\n$/,
    );
  });

  it("shows an Error inside a context object as its message, not {}", async () => {
    const { log } = await import("../src/lib/log.js");
    const coded = Object.assign(new Error("constraint failed"), { code: "SQLITE_CONSTRAINT" });
    log.error("merge rejected", { topic: "larkspur", error: new Error("reply was cut off") });
    log.error("prune failed", { error: coded });

    expect(stderrWrites[0]).toContain('topic="larkspur" error="reply was cut off"');
    expect(stderrWrites[1]).toContain('error="constraint failed (SQLITE_CONSTRAINT)"');
  });

  it("pads single-digit date/time components to two digits", async () => {
    const { log } = await import("../src/lib/log.js");

    // Pin Date to a value where month, day, hour, minute, second are all
    // single-digit so we actually exercise the padding paths.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 5, 3, 7, 9, 42)); // Jan 5, 03:07:09.042 local
    try {
      log.error("pad check");
      expect(stderrWrites[0]).toMatch(/^2026-01-05 03:07:09\.042 \S+ \[ERROR\] pad check\n$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pads milliseconds to three digits", async () => {
    const { log } = await import("../src/lib/log.js");

    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 3, 17, 10, 15, 54, 7)); // ms=7 → "007"
    try {
      log.error("ms check");
      expect(stderrWrites[0]).toMatch(/ 10:15:54\.007 /);
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes a non-empty timezone abbreviation", async () => {
    const { log } = await import("../src/lib/log.js");
    log.error("tz check");

    const line = stderrWrites[0];
    // Pull out the token between the ms and the level bracket.
    const match = line.match(/\.\d{3} (\S+) \[ERROR\]/);
    expect(match).not.toBeNull();
    const tz = match![1];
    expect(tz.length).toBeGreaterThan(0);
    // Should not look like a digit-only time component leaking through.
    expect(tz).not.toMatch(/^\d+$/);
  });
});

describe("log.reserveStdout", () => {
  let stdoutWrites: string[];
  let stderrWrites: string[];

  beforeEach(() => {
    stdoutWrites = [];
    stderrWrites = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array): boolean => {
      stdoutWrites.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrWrites.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes info and debug to stdout until stdout is reserved", async () => {
    const { Logger } = await import("../src/lib/log.js");
    const logger = new Logger("debug");

    logger.info("self-contact created", { slug: "sam-carter" });
    logger.debug("fine detail");

    expect(stdoutWrites).toHaveLength(2);
    expect(stderrWrites).toHaveLength(0);
  });

  it("sends every level to stderr once stdout is reserved", async () => {
    const { Logger } = await import("../src/lib/log.js");
    const logger = new Logger("debug");
    logger.reserveStdout();

    logger.debug("fine detail");
    logger.info("self-contact created", { slug: "sam-carter" });
    logger.warn("retrying");
    logger.error("failed");

    expect(stdoutWrites).toHaveLength(0);
    expect(stderrWrites).toHaveLength(4);
    expect(stderrWrites[1]).toContain('self-contact created slug="sam-carter"');
  });
});
