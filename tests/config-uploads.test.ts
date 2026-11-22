import type { Knex } from "knex";
import { afterEach, beforeEach, describe, it, expect } from "vitest";

import { parseTomlConfig } from "../src/config/toml.js";
import { createTestDb } from "./helpers/db.js";

describe("[uploads] config (M55)", () => {
  it("parses every setting", () => {
    const result = parseTomlConfig(`
[uploads]
enabled = true
max_bytes = 20971520
extensions = ["xlsx", "csv"]
scan = "clamscan"
reminder_hours = 12
reminder_max_messages = 3
`);
    expect(result.uploads).toEqual({
      enabled: true,
      max_bytes: 20971520,
      extensions: ["xlsx", "csv"],
      scan: "clamscan",
      reminder_hours: 12,
      reminder_max_messages: 3,
    });
  });

  it("leaves uploads empty when the section is missing", () => {
    expect(parseTomlConfig("").uploads).toEqual({});
  });

  it("accepts scan = off when it is set explicitly", () => {
    expect(parseTomlConfig(`[uploads]\nscan = "off"`).uploads.scan).toBe("off");
  });

  it("refuses an unknown scan value", () => {
    expect(() => parseTomlConfig(`[uploads]\nscan = "clamav"`)).toThrow(/\[uploads\] scan/);
  });

  it("refuses a max_bytes that isn't a positive integer", () => {
    expect(() => parseTomlConfig(`[uploads]\nmax_bytes = 0`)).toThrow(/max_bytes/);
  });

  it("refuses an extension with a dot or a slash in it", () => {
    expect(() => parseTomlConfig(`[uploads]\nextensions = [".xlsx"]`)).toThrow(/extensions/);
    expect(() => parseTomlConfig(`[uploads]\nextensions = ["a/b"]`)).toThrow(/extensions/);
  });

  it("refuses an upper-case extension", () => {
    expect(() => parseTomlConfig(`[uploads]\nextensions = ["XLSX"]`)).toThrow(/extensions/);
  });

  it("refuses an empty extensions list", () => {
    expect(() => parseTomlConfig(`[uploads]\nextensions = []`)).toThrow(/extensions is empty/);
  });

  it("refuses a max_bytes over the ceiling", () => {
    expect(() => parseTomlConfig(`[uploads]\nmax_bytes = 1073741824`)).toThrow(/at most/);
  });

  it("refuses an unknown key", () => {
    expect(() => parseTomlConfig(`[uploads]\nenable = true`)).toThrow(/unknown key/);
  });

  it("refuses a non-boolean enabled", () => {
    expect(() => parseTomlConfig(`[uploads]\nenabled = "yes"`)).toThrow(/enabled/);
  });
});

describe("the uploads table (M55)", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("stores an upload with noted_count starting at zero", async () => {
    await db("uploads").insert({
      id: "upload-1",
      conversation_id: "conversation-1",
      original_filename: "Book1 (3).xlsx",
      saved_path: "/home/robin/Downloads/Book1 (3).xlsx",
      size_bytes: 48213,
      sha256: "a".repeat(64),
      scan_result: "clean",
      created_at: "2026-10-12T06:00:00.000Z",
    });

    const row = (await db("uploads").where({ id: "upload-1" }).first()) as { noted_count: number };
    expect(row.noted_count).toBe(0);
  });
});
