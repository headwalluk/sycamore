import { describe, it, expect } from "vitest";
import { dateTimeTool } from "../src/tools/date-time.js";

describe("date_time tool", () => {
  it("returns a successful result with all expected fields", async () => {
    const result = await dateTimeTool.handler({}, { env: "development", flow: "conversation" });

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();

    const content = result.content;
    expect(content.iso8601).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z$/);
    expect(content.date).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
    expect(content.time).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(content.timezone).toBeTruthy();
    expect(content.utc_offset).toMatch(/^[+-]\d{2}:\d{2}$/);
    expect(content.day_of_week).toMatch(
      /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/,
    );
    expect(typeof content.unix_epoch).toBe("number");
    expect(content.unix_epoch).toBeGreaterThan(0);
  });

  it("returns a date close to the current time", async () => {
    const before = Math.floor(Date.now() / 1000);
    const result = await dateTimeTool.handler({}, { env: "development", flow: "conversation" });
    const after = Math.floor(Date.now() / 1000);

    expect(result.content.unix_epoch).toBeGreaterThanOrEqual(before);
    expect(result.content.unix_epoch).toBeLessThanOrEqual(after);
  });

  it("has correct tool metadata", () => {
    expect(dateTimeTool.name).toBe("date_time");
    expect(dateTimeTool.category).toBe("system");
    expect(dateTimeTool.dev_only).toBe(false);
    expect(dateTimeTool.mcp_exposable).toBe(true);
    expect(dateTimeTool.cost_hint).toBe("cheap");
  });

  it("produces a valid canonical schema", () => {
    const schema = dateTimeTool.toCanonicalSchema();
    expect(schema.name).toBe("date_time");
    expect(schema.description).toBeTruthy();
    expect(schema.input_schema).toEqual({
      type: "object",
      properties: {},
      required: [],
    });
  });
});
