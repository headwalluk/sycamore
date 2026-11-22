/**
 * Tests for the canonical content-block types and the M33.1 narrowing
 * helpers. The types themselves are tested by virtue of compiling; the
 * runtime helpers (`stringifyToolResultContent`, the type guards) get
 * exercised here.
 */

import { describe, it, expect } from "vitest";
import {
  renderImagePlaceholder,
  stringifyToolResultContent,
} from "../src/providers/content-blocks.js";
import {
  isImageBlock,
  isTextBlock,
  isToolResultBlock,
  isToolUseBlock,
  type ContentBlock,
  type ToolResultBlock,
  type ToolResultContentBlock,
} from "../src/providers/types.js";
import type { ToolResult } from "../src/tools/types.js";

describe("canonical content-block type guards", () => {
  const text: ContentBlock = { type: "text", text: "hello" };
  const toolUse: ContentBlock = { type: "tool_use", id: "id-1", name: "x", input: {} };
  const toolResult: ContentBlock = {
    type: "tool_result",
    tool_use_id: "id-1",
    content: "ok",
  };
  const image: ContentBlock = { type: "image", media_type: "image/png", data: "AAAA" };

  it("isTextBlock returns true only for text blocks", () => {
    expect(isTextBlock(text)).toBe(true);
    expect(isTextBlock(toolUse)).toBe(false);
    expect(isTextBlock(toolResult)).toBe(false);
    expect(isTextBlock(image)).toBe(false);
  });

  it("isImageBlock returns true only for image blocks", () => {
    expect(isImageBlock(text)).toBe(false);
    expect(isImageBlock(toolUse)).toBe(false);
    expect(isImageBlock(toolResult)).toBe(false);
    expect(isImageBlock(image)).toBe(true);
  });

  it("isToolUseBlock returns true only for tool_use blocks", () => {
    expect(isToolUseBlock(text)).toBe(false);
    expect(isToolUseBlock(toolUse)).toBe(true);
    expect(isToolUseBlock(toolResult)).toBe(false);
    expect(isToolUseBlock(image)).toBe(false);
  });

  it("isToolResultBlock returns true only for tool_result blocks", () => {
    expect(isToolResultBlock(text)).toBe(false);
    expect(isToolResultBlock(toolUse)).toBe(false);
    expect(isToolResultBlock(toolResult)).toBe(true);
    expect(isToolResultBlock(image)).toBe(false);
  });
});

describe("ToolResultContentBlock union", () => {
  it("accepts a TextBlock", () => {
    const block: ToolResultContentBlock = { type: "text", text: "hi" };
    expect(block.type).toBe("text");
  });

  it("accepts an ImageBlock", () => {
    const block: ToolResultContentBlock = {
      type: "image",
      media_type: "image/png",
      data: "AAAA",
    };
    expect(block.type).toBe("image");
  });
});

describe("ToolResultBlock.content widening", () => {
  it("accepts the legacy plain-string form", () => {
    const block: ToolResultBlock = {
      type: "tool_result",
      tool_use_id: "id-1",
      content: "ok",
    };
    expect(block.content).toBe("ok");
  });

  it("accepts a mixed text + image array (the rich form)", () => {
    const block: ToolResultBlock = {
      type: "tool_result",
      tool_use_id: "id-1",
      content: [
        { type: "text", text: "saved to disk" },
        { type: "image", media_type: "image/png", data: "AAAA" },
      ],
    };
    expect(Array.isArray(block.content)).toBe(true);
    if (Array.isArray(block.content)) {
      expect(block.content).toHaveLength(2);
    }
  });
});

describe("ToolResult.contentBlocks", () => {
  it("is optional — existing text-only tools continue to compose", () => {
    const result: ToolResult<string> = {
      success: true,
      content: "hello",
    };
    expect(result.contentBlocks).toBeUndefined();
  });

  it("accepts a media-bearing array alongside the text content field", () => {
    const result: ToolResult<string> = {
      success: true,
      content: "captured a frame",
      contentBlocks: [
        { type: "text", text: "captured a frame" },
        { type: "image", media_type: "image/jpeg", data: "AAAA" },
      ],
    };
    expect(result.contentBlocks).toHaveLength(2);
  });
});

describe("renderImagePlaceholder", () => {
  it("formats an ImageBlock as [image: <media_type>, <NB>]", () => {
    // 4096-char base64 ≈ 3072 raw bytes ≈ 3 KB.
    const out = renderImagePlaceholder({
      type: "image",
      media_type: "image/png",
      data: "A".repeat(4096),
    });
    expect(out).toBe("[image: image/png, 3 KB]");
  });

  it("scales the size with the base64 payload length", () => {
    const out = renderImagePlaceholder({
      type: "image",
      media_type: "image/jpeg",
      data: "A".repeat(40960), // ~30 KB raw
    });
    expect(out).toMatch(/^\[image: image\/jpeg, 30 KB\]$/);
  });

  it("preserves the media_type verbatim across the four supported formats", () => {
    for (const mime of ["image/jpeg", "image/png", "image/webp", "image/gif"]) {
      const out = renderImagePlaceholder({ type: "image", media_type: mime, data: "AAAA" });
      expect(out.startsWith(`[image: ${mime}, `)).toBe(true);
    }
  });
});

describe("stringifyToolResultContent", () => {
  it("returns the legacy string form verbatim", () => {
    expect(stringifyToolResultContent("hello world")).toBe("hello world");
  });

  it("returns the empty string for an empty array", () => {
    expect(stringifyToolResultContent([])).toBe("");
  });

  it("joins a text-only array with newlines", () => {
    const out = stringifyToolResultContent([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ]);
    expect(out).toBe("first\nsecond");
  });

  it("renders an image block as a sized placeholder", () => {
    // 4096-char base64 string ≈ 3072 raw bytes ≈ 3 KB.
    const data = "A".repeat(4096);
    const out = stringifyToolResultContent([{ type: "image", media_type: "image/png", data }]);
    expect(out).toMatch(/^\[image: image\/png, 3 KB\]$/);
  });

  it("interleaves text and image blocks in declaration order", () => {
    const out = stringifyToolResultContent([
      { type: "text", text: "before" },
      { type: "image", media_type: "image/jpeg", data: "AAAA" },
      { type: "text", text: "after" },
    ]);
    const lines = out.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("before");
    expect(lines[1]).toMatch(/^\[image: image\/jpeg/);
    expect(lines[2]).toBe("after");
  });
});
