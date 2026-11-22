/**
 * Anthropic adapter cache-control behaviour.
 *
 * Anthropic caps `cache_control` markers at 4 per request. Sycamore's
 * memory strategy may mark several system tiers as cacheable; the
 * adapter dedupes to a single cache breakpoint at the LAST marked
 * block, leaving headroom for cache breakpoints elsewhere in the
 * request (notably `tools[]`).
 */

import { describe, it, expect } from "vitest";
import type {
  ImageBlockParam,
  MessageParam,
} from "@anthropic-ai/sdk/resources/messages/messages.js";
import {
  mapContentToParam,
  mapMessages,
  mapSystemBlocks,
  markLastImageBearingMessageForCache,
} from "../src/providers/anthropic.js";
import type { ContentBlock, SystemBlock } from "../src/providers/types.js";

function block(text: string, cached: boolean): SystemBlock {
  return cached ? { text, cacheControl: "ephemeral" } : { text };
}

describe("mapSystemBlocks", () => {
  it("emits cache_control on the LAST marked block only", () => {
    const out = mapSystemBlocks([
      block("soul", true),
      block("safety", true),
      block("core", true),
      block("long-term", true),
      block("short-term", false),
    ]);
    expect(out).toHaveLength(5);
    // First three marked blocks have NO cache_control after dedup.
    expect("cache_control" in out[0]).toBe(false);
    expect("cache_control" in out[1]).toBe(false);
    expect("cache_control" in out[2]).toBe(false);
    // The last marked block keeps its cache_control.
    expect(out[3].cache_control).toEqual({ type: "ephemeral" });
    // Unmarked block stays unmarked.
    expect("cache_control" in out[4]).toBe(false);
  });

  it("emits exactly one cache_control even with a single marked block", () => {
    const out = mapSystemBlocks([block("soul", true)]);
    expect(out[0].cache_control).toEqual({ type: "ephemeral" });
  });

  it("emits no cache_control when no blocks are marked", () => {
    const out = mapSystemBlocks([block("a", false), block("b", false)]);
    expect(out.every((b) => !("cache_control" in b))).toBe(true);
  });

  it("preserves block order and text content", () => {
    const out = mapSystemBlocks([block("first", false), block("second", true)]);
    expect(out.map((b) => b.text)).toEqual(["first", "second"]);
  });

  it("keeps the LAST marked block even when later unmarked blocks follow", () => {
    // Realistic Sycamore layout: SOUL/SAFETY/core/long-term marked,
    // then short-term/contact/locale unmarked. The cache breakpoint
    // must land on long-term, not on something later that was never
    // marked.
    const out = mapSystemBlocks([
      block("soul", true),
      block("safety", true),
      block("core", true),
      block("long-term", true),
      block("short-term", false),
      block("contact", false),
      block("locale", false),
    ]);
    expect(out[3].cache_control).toEqual({ type: "ephemeral" });
    // No cache_control on the unmarked blocks.
    expect("cache_control" in out[4]).toBe(false);
    expect("cache_control" in out[5]).toBe(false);
    expect("cache_control" in out[6]).toBe(false);
  });

  it("respects the 4-breakpoint Anthropic limit by emitting at most 1 system marker (leaves room for tools[])", () => {
    const out = mapSystemBlocks([
      block("a", true),
      block("b", true),
      block("c", true),
      block("d", true),
      block("e", true),
    ]);
    const markerCount = out.filter((b) => "cache_control" in b).length;
    expect(markerCount).toBe(1);
  });
});

// ── Image-block native passthrough (M33.4) ────────────────────────

describe("mapContentToParam — image content", () => {
  it("maps a top-level ImageBlock to Anthropic's base64 image param", () => {
    const blocks: ContentBlock[] = [
      { type: "text", text: "look at this:" },
      { type: "image", media_type: "image/png", data: "AAAA" },
    ];
    const out = mapContentToParam(blocks);
    expect(Array.isArray(out)).toBe(true);
    if (Array.isArray(out)) {
      expect(out).toHaveLength(2);
      expect(out[0]).toEqual({ type: "text", text: "look at this:" });
      const img = out[1] as ImageBlockParam;
      expect(img.type).toBe("image");
      expect(img.source).toEqual({
        type: "base64",
        media_type: "image/png",
        data: "AAAA",
      });
    }
  });

  it("maps a tool_result with a string content unchanged (legacy form)", () => {
    const blocks: ContentBlock[] = [
      { type: "tool_result", tool_use_id: "tu-1", content: "hello world" },
    ];
    const out = mapContentToParam(blocks);
    if (Array.isArray(out)) {
      expect(out[0]).toMatchObject({
        type: "tool_result",
        tool_use_id: "tu-1",
        content: "hello world",
      });
    }
  });

  it("maps a tool_result with mixed text+image content into Anthropic's array form natively (no stringification)", () => {
    const blocks: ContentBlock[] = [
      {
        type: "tool_result",
        tool_use_id: "tu-1",
        content: [
          { type: "text", text: "captured a frame" },
          { type: "image", media_type: "image/jpeg", data: "BBBB" },
        ],
      },
    ];
    const out = mapContentToParam(blocks);
    if (Array.isArray(out)) {
      const tr = out[0];
      expect(tr.type).toBe("tool_result");
      if (tr.type === "tool_result" && Array.isArray(tr.content)) {
        expect(tr.content).toHaveLength(2);
        expect(tr.content[0]).toEqual({ type: "text", text: "captured a frame" });
        expect(tr.content[1]).toEqual({
          type: "image",
          source: { type: "base64", media_type: "image/jpeg", data: "BBBB" },
        });
      }
    }
  });

  it("passes the four supported image mime types straight through", () => {
    for (const mime of ["image/jpeg", "image/png", "image/webp", "image/gif"]) {
      const out = mapContentToParam([{ type: "image", media_type: mime, data: "AAAA" }]);
      if (Array.isArray(out)) {
        const img = out[0] as ImageBlockParam;
        expect(img.source).toMatchObject({ media_type: mime });
      }
    }
  });
});

// ── markLastImageBearingMessageForCache (M33.4 Layer 1) ──────────

describe("markLastImageBearingMessageForCache", () => {
  function userMessage(content: ContentBlock[]): MessageParam {
    const mapped = mapContentToParam(content);
    return { role: "user", content: Array.isArray(mapped) ? mapped : mapped };
  }

  function assistantTextMessage(text: string): MessageParam {
    return { role: "assistant", content: text };
  }

  it("returns messages unchanged when no image is present", () => {
    const input = mapMessages([
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "hi back" }] },
    ]);
    const out = markLastImageBearingMessageForCache(input);
    expect(out).toEqual(input);
    const lastContent = out[1].content;
    if (Array.isArray(lastContent)) {
      expect("cache_control" in lastContent[0]).toBe(false);
    }
  });

  it("marks the LAST content block of the only image-bearing message", () => {
    const input = [
      userMessage([
        { type: "text", text: "look:" },
        { type: "image", media_type: "image/png", data: "AAAA" },
      ]),
    ];
    const out = markLastImageBearingMessageForCache(input);
    const content = out[0].content;
    expect(Array.isArray(content)).toBe(true);
    if (Array.isArray(content)) {
      expect("cache_control" in content[0]).toBe(false);
      expect((content[1] as ImageBlockParam).cache_control).toEqual({ type: "ephemeral" });
    }
  });

  it("marks the LAST image-bearing message when several carry images", () => {
    const input = [
      userMessage([
        { type: "text", text: "first image:" },
        { type: "image", media_type: "image/jpeg", data: "AAAA" },
      ]),
      assistantTextMessage("got it"),
      userMessage([
        { type: "text", text: "second image:" },
        { type: "image", media_type: "image/png", data: "BBBB" },
      ]),
      assistantTextMessage("seen"),
    ];
    const out = markLastImageBearingMessageForCache(input);

    // First image-bearing message is NOT marked.
    const first = out[0].content;
    if (Array.isArray(first)) {
      expect("cache_control" in first[1]).toBe(false);
    }
    // Latest image-bearing message IS marked, on its last block.
    const latest = out[2].content;
    if (Array.isArray(latest)) {
      expect((latest[1] as ImageBlockParam).cache_control).toEqual({ type: "ephemeral" });
    }
    // Trailing assistant messages stay untouched.
    expect(out[3]).toEqual(input[3]);
  });

  it("detects images nested inside tool_result.content arrays", () => {
    const input = mapMessages([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-1",
            content: [
              { type: "text", text: "scaled a frame" },
              { type: "image", media_type: "image/png", data: "BBBB" },
            ],
          },
        ],
      },
    ]);
    const out = markLastImageBearingMessageForCache(input);
    const content = out[0].content;
    if (Array.isArray(content)) {
      // The marker lands on the message's last content block (the tool_result itself),
      // not on the image nested inside it.
      expect((content[0] as { cache_control?: unknown }).cache_control).toEqual({
        type: "ephemeral",
      });
    }
  });

  it("does not mutate the input messages array (returns a new structure)", () => {
    const input = [
      userMessage([
        { type: "text", text: "look:" },
        { type: "image", media_type: "image/png", data: "AAAA" },
      ]),
    ];
    const snapshot = JSON.parse(JSON.stringify(input));
    markLastImageBearingMessageForCache(input);
    expect(input).toEqual(snapshot);
  });

  it("ignores string-content messages (no array to mark)", () => {
    const input: MessageParam[] = [
      { role: "user", content: "no image here" },
      { role: "assistant", content: "fine" },
    ];
    const out = markLastImageBearingMessageForCache(input);
    expect(out).toEqual(input);
  });
});
