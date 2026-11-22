/**
 * Tests for the pure config parsers.
 *
 * These import from `src/config/parsers.ts` directly, NOT from
 * `src/config/index.ts` — the parsers file has no side effects, so no
 * module-level TOML load is triggered and each test runs against the
 * functions in isolation. This is why the parsers live in their own file;
 * see the doc comment in `src/config/parsers.ts` for rationale.
 */

import { describe, it, expect } from "vitest";
import {
  buildDbConnection,
  parseBool,
  parseDbClient,
  parseLogLevel,
  parseNodeEnv,
  parsePort,
  parseToolsEnabled,
} from "../src/config/parsers.js";

describe("parseNodeEnv", () => {
  it("returns production when raw is undefined, so a forgotten NODE_ENV fails closed", () => {
    expect(parseNodeEnv(undefined)).toBe("production");
  });

  it.each(["development", "production", "test"] as const)("accepts '%s'", (value) => {
    expect(parseNodeEnv(value)).toBe(value);
  });

  it("rejects the short alias 'dev'", () => {
    expect(() => parseNodeEnv("dev")).toThrow(/Invalid NODE_ENV: "dev"/);
  });

  it("rejects the short alias 'prod'", () => {
    expect(() => parseNodeEnv("prod")).toThrow(/Invalid NODE_ENV: "prod"/);
  });

  it("rejects an empty string", () => {
    expect(() => parseNodeEnv("")).toThrow(/Invalid NODE_ENV/);
  });

  it("rejects arbitrary garbage", () => {
    expect(() => parseNodeEnv("banana")).toThrow(/Invalid NODE_ENV: "banana"/);
  });

  it("is case-sensitive", () => {
    expect(() => parseNodeEnv("DEVELOPMENT")).toThrow(/Invalid NODE_ENV/);
    expect(() => parseNodeEnv("Development")).toThrow(/Invalid NODE_ENV/);
  });

  it("rejects whitespace-padded values", () => {
    expect(() => parseNodeEnv(" development ")).toThrow(/Invalid NODE_ENV/);
  });

  it("lists all valid options in the error message", () => {
    expect(() => parseNodeEnv("wrong")).toThrow(/Must be one of: development, production, test\./);
  });
});

describe("parseDbClient", () => {
  it("returns the default when raw is undefined", () => {
    expect(parseDbClient(undefined)).toBe("better-sqlite3");
  });

  it.each(["better-sqlite3", "pg", "mysql2"] as const)("accepts '%s'", (value) => {
    expect(parseDbClient(value)).toBe(value);
  });

  it("rejects close-but-wrong aliases", () => {
    expect(() => parseDbClient("postgres")).toThrow(/Invalid DB_CLIENT: "postgres"/);
    expect(() => parseDbClient("mysql")).toThrow(/Invalid DB_CLIENT: "mysql"/);
    expect(() => parseDbClient("sqlite")).toThrow(/Invalid DB_CLIENT: "sqlite"/);
    expect(() => parseDbClient("sqlite3")).toThrow(/Invalid DB_CLIENT: "sqlite3"/);
  });

  it("rejects an empty string", () => {
    expect(() => parseDbClient("")).toThrow(/Invalid DB_CLIENT/);
  });

  it("lists all valid options in the error message", () => {
    expect(() => parseDbClient("wrong")).toThrow(/Must be one of: better-sqlite3, pg, mysql2\./);
  });
});

describe("parseLogLevel", () => {
  it("returns the default when raw is undefined", () => {
    expect(parseLogLevel(undefined)).toBe("info");
  });

  it.each(["debug", "info", "warn", "error"] as const)("accepts '%s'", (value) => {
    expect(parseLogLevel(value)).toBe(value);
  });

  it("rejects close-but-wrong names", () => {
    expect(() => parseLogLevel("verbose")).toThrow(/Invalid LOG_LEVEL/);
    expect(() => parseLogLevel("trace")).toThrow(/Invalid LOG_LEVEL/);
    expect(() => parseLogLevel("fatal")).toThrow(/Invalid LOG_LEVEL/);
    expect(() => parseLogLevel("warning")).toThrow(/Invalid LOG_LEVEL/);
  });

  it("rejects an empty string", () => {
    expect(() => parseLogLevel("")).toThrow(/Invalid LOG_LEVEL/);
  });

  it("is case-sensitive", () => {
    expect(() => parseLogLevel("INFO")).toThrow(/Invalid LOG_LEVEL/);
    expect(() => parseLogLevel("Info")).toThrow(/Invalid LOG_LEVEL/);
  });

  it("lists all valid options in the error message", () => {
    expect(() => parseLogLevel("wrong")).toThrow(/Must be one of: debug, info, warn, error\./);
  });
});

describe("parsePort", () => {
  it.each([
    ["1", 1],
    ["80", 80],
    ["3000", 3000],
    ["65535", 65535],
  ])("accepts '%s' and returns %i", (raw, expected) => {
    expect(parsePort(raw, "HTTP_PORT")).toBe(expected);
  });

  it("rejects 0 (below the minimum)", () => {
    expect(() => parsePort("0", "HTTP_PORT")).toThrow(
      /Invalid HTTP_PORT: "0". Must be an integer between 1 and 65535\./,
    );
  });

  it("rejects 65536 (above the maximum)", () => {
    expect(() => parsePort("65536", "HTTP_PORT")).toThrow(/Invalid HTTP_PORT: "65536"/);
  });

  it("rejects negative numbers", () => {
    expect(() => parsePort("-1", "HTTP_PORT")).toThrow(/Invalid HTTP_PORT: "-1"/);
  });

  it("rejects non-numeric strings", () => {
    expect(() => parsePort("abc", "HTTP_PORT")).toThrow(/Invalid HTTP_PORT: "abc"/);
  });

  it("rejects an empty string", () => {
    expect(() => parsePort("", "HTTP_PORT")).toThrow(/Invalid HTTP_PORT: ""/);
  });

  it("rejects floats even when the integer portion is valid", () => {
    // Number.parseInt("3.14", 10) returns 3, which would be a valid port.
    // We want this to fail because it's not a bare integer string.
    expect(() => parsePort("3.14", "HTTP_PORT")).toThrow(/Invalid HTTP_PORT: "3.14"/);
  });

  it("rejects numbers with trailing garbage", () => {
    // Number.parseInt("3000abc", 10) returns 3000. We want it to fail.
    expect(() => parsePort("3000abc", "HTTP_PORT")).toThrow(/Invalid HTTP_PORT: "3000abc"/);
  });

  it("rejects whitespace-padded values", () => {
    expect(() => parsePort(" 3000", "HTTP_PORT")).toThrow(/Invalid HTTP_PORT: " 3000"/);
    expect(() => parsePort("3000 ", "HTTP_PORT")).toThrow(/Invalid HTTP_PORT: "3000 "/);
  });

  it("uses the provided key name in the error message", () => {
    expect(() => parsePort("abc", "SOME_OTHER_PORT")).toThrow(/Invalid SOME_OTHER_PORT/);
  });
});

describe("buildDbConnection", () => {
  describe("for better-sqlite3", () => {
    it("returns the default file path when dbFile is undefined", () => {
      expect(buildDbConnection("better-sqlite3", undefined, undefined)).toEqual({
        filename: "~/.sycamore/data/sycamore.sqlite",
      });
    });

    it("returns the default file path when dbFile is an empty string", () => {
      expect(buildDbConnection("better-sqlite3", "", undefined)).toEqual({
        filename: "~/.sycamore/data/sycamore.sqlite",
      });
    });

    it("uses a custom defaultDbFile when provided", () => {
      expect(
        buildDbConnection("better-sqlite3", undefined, undefined, "/opt/data/my.sqlite"),
      ).toEqual({ filename: "/opt/data/my.sqlite" });
    });

    it("uses the provided dbFile path", () => {
      expect(buildDbConnection("better-sqlite3", "./var/custom.db", undefined)).toEqual({
        filename: "./var/custom.db",
      });
    });

    it("ignores dbConnection even when it is set", () => {
      expect(buildDbConnection("better-sqlite3", "./var/custom.db", "postgres://ignored")).toEqual({
        filename: "./var/custom.db",
      });
    });
  });

  describe("for pg", () => {
    it("returns the connection string when set", () => {
      expect(
        buildDbConnection("pg", undefined, "postgres://user:pass@localhost:5432/sycamore"),
      ).toBe("postgres://user:pass@localhost:5432/sycamore");
    });

    it("throws when dbConnection is undefined", () => {
      expect(() => buildDbConnection("pg", undefined, undefined)).toThrow(
        /DB_CLIENT="pg" requires DB_CONNECTION/,
      );
    });

    it("throws when dbConnection is an empty string", () => {
      expect(() => buildDbConnection("pg", undefined, "")).toThrow(
        /DB_CLIENT="pg" requires DB_CONNECTION/,
      );
    });

    it("ignores dbFile even when it is set", () => {
      expect(buildDbConnection("pg", "./var/ignored.db", "postgres://host/db")).toBe(
        "postgres://host/db",
      );
    });
  });

  describe("for mysql2", () => {
    it("returns the connection string when set", () => {
      expect(buildDbConnection("mysql2", undefined, "mysql://host/db")).toBe("mysql://host/db");
    });

    it("throws when dbConnection is undefined", () => {
      expect(() => buildDbConnection("mysql2", undefined, undefined)).toThrow(
        /DB_CLIENT="mysql2" requires DB_CONNECTION/,
      );
    });
  });
});

// ── parseToolsEnabled ─────────────────────────────────────────────

describe("parseToolsEnabled", () => {
  it("returns an empty array when raw is undefined", () => {
    expect(parseToolsEnabled(undefined)).toEqual([]);
  });

  it("returns an empty array when raw is an empty string", () => {
    expect(parseToolsEnabled("")).toEqual([]);
  });

  it("returns an empty array when raw is only whitespace", () => {
    expect(parseToolsEnabled("   ")).toEqual([]);
  });

  it("parses a single tool name", () => {
    expect(parseToolsEnabled("shell_exec")).toEqual(["shell_exec"]);
  });

  it("parses comma-separated tool names", () => {
    expect(parseToolsEnabled("shell_exec,file_read,web_fetch")).toEqual([
      "shell_exec",
      "file_read",
      "web_fetch",
    ]);
  });

  it("trims whitespace around names", () => {
    expect(parseToolsEnabled(" shell_exec , file_read , web_fetch ")).toEqual([
      "shell_exec",
      "file_read",
      "web_fetch",
    ]);
  });

  it("drops empty segments from trailing commas", () => {
    expect(parseToolsEnabled("shell_exec,")).toEqual(["shell_exec"]);
  });

  it("drops empty segments from double commas", () => {
    expect(parseToolsEnabled("shell_exec,,file_read")).toEqual(["shell_exec", "file_read"]);
  });
});

// ── parseBool ─────────────────────────────────────────────────────

describe("parseBool", () => {
  it('returns true for "true"', () => {
    expect(parseBool("true", "TEST_FLAG", false)).toBe(true);
  });

  it('returns false for "false"', () => {
    expect(parseBool("false", "TEST_FLAG", true)).toBe(false);
  });

  it("returns the fallback when raw is undefined", () => {
    expect(parseBool(undefined, "TEST_FLAG", true)).toBe(true);
    expect(parseBool(undefined, "TEST_FLAG", false)).toBe(false);
  });

  it('rejects "yes"', () => {
    expect(() => parseBool("yes", "TEST_FLAG", false)).toThrow(
      'Invalid TEST_FLAG: "yes". Must be "true" or "false".',
    );
  });

  it('rejects "1"', () => {
    expect(() => parseBool("1", "TEST_FLAG", false)).toThrow(/Must be "true" or "false"/);
  });

  it('rejects "TRUE" (case-sensitive)', () => {
    expect(() => parseBool("TRUE", "TEST_FLAG", false)).toThrow(/Must be "true" or "false"/);
  });

  it("rejects empty string", () => {
    expect(() => parseBool("", "TEST_FLAG", false)).toThrow(/Must be "true" or "false"/);
  });
});
