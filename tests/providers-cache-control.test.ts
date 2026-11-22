/**
 * Tests for the per-provider tool-array cache-control helper.
 *
 * The helper marks only the LAST tool in the array — that single
 * cache_control breakpoint covers the entire tools[] for Anthropic
 * prompt caching. Tools change only on operator config + restart, so
 * caching them is a clear win.
 */

import { describe, it, expect } from "vitest";
import { markLastToolForCache } from "../src/providers/cache-control.js";
import type { CanonicalToolDef } from "../src/providers/types.js";

function tool(name: string, extra: Partial<CanonicalToolDef> = {}): CanonicalToolDef {
  return {
    name,
    description: `desc-${name}`,
    input_schema: { type: "object", properties: {}, required: [] },
    ...extra,
  };
}

describe("markLastToolForCache", () => {
  it("returns the empty array unchanged", () => {
    expect(markLastToolForCache([])).toEqual([]);
  });

  it("marks the last tool with cacheControl: ephemeral", () => {
    const out = markLastToolForCache([tool("a"), tool("b"), tool("c")]);
    expect(out[0].cacheControl).toBeUndefined();
    expect(out[1].cacheControl).toBeUndefined();
    expect(out[2].cacheControl).toBe("ephemeral");
  });

  it("marks a single-element array's only tool", () => {
    const out = markLastToolForCache([tool("solo")]);
    expect(out[0].cacheControl).toBe("ephemeral");
  });

  it("does not mutate the input array or its elements", () => {
    const original = [tool("a"), tool("b")];
    const snapshot = JSON.parse(JSON.stringify(original));
    markLastToolForCache(original);
    expect(original).toEqual(snapshot);
  });

  it("is idempotent on already-marked input", () => {
    const once = markLastToolForCache([tool("a"), tool("b")]);
    const twice = markLastToolForCache(once);
    // Same shape; the early-return path means the object reference
    // is preserved when already marked.
    expect(twice).toBe(once);
  });

  it("does not disturb cacheControl explicitly set on earlier tools", () => {
    const out = markLastToolForCache([
      tool("a", { cacheControl: "ephemeral" }),
      tool("b"),
      tool("c"),
    ]);
    expect(out[0].cacheControl).toBe("ephemeral");
    expect(out[1].cacheControl).toBeUndefined();
    expect(out[2].cacheControl).toBe("ephemeral");
  });
});
