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
import { buildDbConnection, parseNodeEnv } from "../src/config/parsers.js";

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
        /client = "pg" needs \[database\] connection/,
      );
    });

    it("throws when dbConnection is an empty string", () => {
      expect(() => buildDbConnection("pg", undefined, "")).toThrow(
        /client = "pg" needs \[database\] connection/,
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
        /client = "mysql2" needs \[database\] connection/,
      );
    });
  });
});
