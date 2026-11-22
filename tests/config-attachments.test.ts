import type { Knex } from "knex";
import { afterEach, beforeEach, describe, it, expect } from "vitest";

import { ATTACHMENT_MIME_TYPES } from "../src/attachments/types.js";
import { parseTomlConfig } from "../src/config/toml.js";
import { ATTACHMENTS_DEFAULTS } from "../src/constants.js";
import { createTestDb } from "./helpers/db.js";

describe("[attachments] config (M59)", () => {
  it("parses every setting", () => {
    const result = parseTomlConfig(`
[attachments]
enabled = true
max_bytes = 20971520
retention_days = 3
max_per_conversation = 10
extensions = ["png", "xlsx"]
`);
    expect(result.attachments).toEqual({
      enabled: true,
      max_bytes: 20971520,
      retention_days: 3,
      max_per_conversation: 10,
      extensions: ["png", "xlsx"],
    });
  });

  it("leaves attachments empty when the section is missing", () => {
    expect(parseTomlConfig("").attachments).toEqual({});
  });

  it("refuses an extension Sycamore has no MIME type for", () => {
    expect(() => parseTomlConfig(`[attachments]\nextensions = ["sh"]`)).toThrow(
      /"sh" isn't a type Sycamore can attach/,
    );
    expect(() => parseTomlConfig(`[attachments]\nextensions = ["svg"]`)).toThrow(/svg/);
  });

  it("refuses an upper-case or dotted extension", () => {
    expect(() => parseTomlConfig(`[attachments]\nextensions = ["PNG"]`)).toThrow(/extensions/);
    expect(() => parseTomlConfig(`[attachments]\nextensions = [".png"]`)).toThrow(/extensions/);
  });

  it("refuses an empty extensions list", () => {
    expect(() => parseTomlConfig(`[attachments]\nextensions = []`)).toThrow(/extensions is empty/);
  });

  it("refuses a max_bytes that isn't a positive integer, or is over the ceiling", () => {
    expect(() => parseTomlConfig(`[attachments]\nmax_bytes = 0`)).toThrow(/max_bytes/);
    expect(() => parseTomlConfig(`[attachments]\nmax_bytes = 1073741824`)).toThrow(/at most/);
  });

  it("refuses a retention under one day", () => {
    expect(() => parseTomlConfig(`[attachments]\nretention_days = 0`)).toThrow(/retention_days/);
  });

  it("refuses a max_per_conversation that isn't a positive integer", () => {
    expect(() => parseTomlConfig(`[attachments]\nmax_per_conversation = -1`)).toThrow(
      /max_per_conversation/,
    );
  });

  it("refuses an unknown key", () => {
    expect(() => parseTomlConfig(`[attachments]\nenable = true`)).toThrow(/unknown key/);
  });

  it("refuses a non-boolean enabled", () => {
    expect(() => parseTomlConfig(`[attachments]\nenabled = "yes"`)).toThrow(/enabled/);
  });

  it("ships a default extension list that is all in the MIME table", () => {
    for (const extension of ATTACHMENTS_DEFAULTS.EXTENSIONS) {
      expect(Object.keys(ATTACHMENT_MIME_TYPES)).toContain(extension);
    }
  });
});

describe("the attachments table (M59)", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("stores an attachment with deleted_at starting empty", async () => {
    await db("attachments").insert({
      id: "att_1",
      conversation_id: "conversation-1",
      turn_id: "turn-1",
      original_path: "/home/wren/Pictures/robot.png",
      stored_path: "/home/wren/.sycamore/data/attachments/conversation-1/robot.png",
      filename: "robot.png",
      mime: "image/png",
      size_bytes: 48213,
      sha256: "a".repeat(64),
      created_at: "2026-10-20T10:00:00.000Z",
      expires_at: "2026-10-27T10:00:00.000Z",
    });

    const row = (await db("attachments").where({ id: "att_1" }).first()) as {
      deleted_at: string | null;
    };
    expect(row.deleted_at).toBeNull();
  });
});
