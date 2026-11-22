/**
 * Tests for the per-turn compression helpers (M33.7).
 *
 * The helpers are exported "for unit testing" — not part of the
 * strategy's public API. The orchestration in `compressTurnForStandardStrategy`
 * is exercised in `tests/compression-sweep.test.ts`; this file focuses
 * on how the helpers handle the M33 canonical types (top-level
 * ImageBlock, tool_result with array-form content).
 */

import { describe, it, expect } from "vitest";
import {
  blocksTokens,
  renderAssistantForPrompt,
  renderToolResultsForPrompt,
  renderTriggerForPrompt,
  triggerTokens,
} from "../src/memory/strategies/standard-2026-04/compression.js";
import type { ContentBlock } from "../src/providers/types.js";

function encode(blocks: ContentBlock[]): string {
  return JSON.stringify(blocks);
}

// ── blocksTokens ──────────────────────────────────────────────────

describe("blocksTokens", () => {
  it("returns 0 for an empty array", () => {
    expect(blocksTokens(encode([]))).toBe(0);
  });

  it("counts text blocks", () => {
    expect(blocksTokens(encode([{ type: "text", text: "hello world" }]))).toBeGreaterThan(0);
  });

  it("counts tool_use blocks via name + serialised input", () => {
    const out = blocksTokens(
      encode([{ type: "tool_use", id: "tu1", name: "shell_exec", input: { command: "ls" } }]),
    );
    expect(out).toBeGreaterThan(0);
  });

  it("counts tool_result blocks via stringifyToolResultContent (string form)", () => {
    expect(
      blocksTokens(encode([{ type: "tool_result", tool_use_id: "tu1", content: "ok" }])),
    ).toBeGreaterThan(0);
  });

  it("counts a top-level ImageBlock as its placeholder text (not its base64 bytes)", () => {
    // A 4096-char base64 string would dominate the estimate if counted
    // raw. The placeholder "[image: image/png, 3 KB]" is ~24 chars —
    // far smaller. Cross-check: the same image inside a tool_result
    // gives the same placeholder cost.
    const topLevel = blocksTokens(
      encode([{ type: "image", media_type: "image/png", data: "A".repeat(4096) }]),
    );
    const insideToolResult = blocksTokens(
      encode([
        {
          type: "tool_result",
          tool_use_id: "tu1",
          content: [{ type: "image", media_type: "image/png", data: "A".repeat(4096) }],
        },
      ]),
    );
    expect(topLevel).toBeGreaterThan(0);
    expect(topLevel).toBeLessThan(20); // far less than 4096/4 ≈ 1024 raw chars would suggest
    expect(insideToolResult).toBe(topLevel);
  });

  it("sums contributions across mixed block types", () => {
    const out = blocksTokens(
      encode([
        { type: "text", text: "describe this:" },
        { type: "image", media_type: "image/jpeg", data: "AAAA" },
        { type: "tool_use", id: "tu1", name: "noop", input: {} },
      ]),
    );
    expect(out).toBeGreaterThan(0);
  });
});

// ── renderAssistantForPrompt ──────────────────────────────────────

describe("renderAssistantForPrompt", () => {
  it("returns empty string for an empty array", () => {
    expect(renderAssistantForPrompt(encode([]))).toBe("");
  });

  it("emits text blocks verbatim", () => {
    expect(renderAssistantForPrompt(encode([{ type: "text", text: "hello" }]))).toBe("hello");
  });

  it("emits a marker for tool_use blocks", () => {
    const out = renderAssistantForPrompt(
      encode([{ type: "tool_use", id: "tu1", name: "shell_exec", input: { command: "ls" } }]),
    );
    expect(out).toBe('[tool_use shell_exec({"command":"ls"})]');
  });

  it("emits a placeholder for ImageBlocks (no provider emits them in v1, but forward-compat)", () => {
    const out = renderAssistantForPrompt(
      encode([{ type: "image", media_type: "image/png", data: "A".repeat(4096) }]),
    );
    expect(out).toMatch(/^\[image: image\/png, 3 KB\]$/);
  });

  it("joins multiple blocks with a blank line", () => {
    const out = renderAssistantForPrompt(
      encode([
        { type: "text", text: "first" },
        { type: "tool_use", id: "tu1", name: "f", input: {} },
        { type: "text", text: "second" },
      ]),
    );
    expect(out.split("\n\n")).toEqual(["first", "[tool_use f({})]", "second"]);
  });

  it("drops tool_result blocks (they belong in tool_results column, not assistant_blocks)", () => {
    // Canonical invariant: assistant_blocks should never contain a
    // tool_result. If one slips in, we silently drop it here rather
    // than crash. The Anthropic adapter and openai-format issue the
    // log.warn at request-mapping time.
    const out = renderAssistantForPrompt(
      encode([
        { type: "text", text: "kept" },
        { type: "tool_result", tool_use_id: "x", content: "should be dropped" },
      ]),
    );
    expect(out).toBe("kept");
  });
});

// ── renderToolResultsForPrompt ────────────────────────────────────

describe("renderToolResultsForPrompt", () => {
  it("returns empty string for an empty array", () => {
    expect(renderToolResultsForPrompt(encode([]))).toBe("");
  });

  it("renders a single tool_result with string content", () => {
    expect(
      renderToolResultsForPrompt(
        encode([{ type: "tool_result", tool_use_id: "tu1", content: "README.md\nsrc/" }]),
      ),
    ).toBe("README.md\nsrc/");
  });

  it("renders a tool_result with mixed text+image content as text + placeholder", () => {
    const out = renderToolResultsForPrompt(
      encode([
        {
          type: "tool_result",
          tool_use_id: "tu1",
          content: [
            { type: "text", text: "captured frame" },
            { type: "image", media_type: "image/jpeg", data: "A".repeat(4096) },
          ],
        },
      ]),
    );
    expect(out).toBe("captured frame\n[image: image/jpeg, 3 KB]");
  });

  it("joins multiple tool_results with the divider", () => {
    const out = renderToolResultsForPrompt(
      encode([
        { type: "tool_result", tool_use_id: "tu1", content: "alpha" },
        { type: "tool_result", tool_use_id: "tu2", content: "beta" },
      ]),
    );
    expect(out).toBe("alpha\n\n---\n\nbeta");
  });

  it("ignores non-tool_result blocks if any sneak in (column invariant)", () => {
    const out = renderToolResultsForPrompt(
      encode([
        { type: "tool_result", tool_use_id: "tu1", content: "kept" },
        { type: "text", text: "should be ignored" },
        { type: "image", media_type: "image/png", data: "AAAA" },
      ]),
    );
    expect(out).toBe("kept");
  });
});

// ── triggerTokens (M33.8b) ────────────────────────────────────────

describe("triggerTokens", () => {
  it("returns 0 for a trigger with no text and no blocks", () => {
    expect(triggerTokens(JSON.stringify({ kind: "human", text: "" }))).toBe(0);
  });

  it("counts text-only triggers via the standard chars-per-token estimate", () => {
    // "hello" → 5 chars → 2 tokens (ceil 5/4).
    expect(triggerTokens(JSON.stringify({ kind: "human", text: "hello" }))).toBe(2);
  });

  it("adds image placeholder cost when contentBlocks are present", () => {
    // Image bytes never reach the count — a 4096-char base64 contributes
    // only the placeholder "[image: image/png, 3 KB]" (~24 chars).
    const textOnly = triggerTokens(JSON.stringify({ kind: "human", text: "look:" }));
    const withImage = triggerTokens(
      JSON.stringify({
        kind: "human",
        text: "look:",
        contentBlocks: [{ type: "image", media_type: "image/png", data: "A".repeat(4096) }],
      }),
    );
    expect(withImage).toBeGreaterThan(textOnly);
    // Far less than 4096 raw bytes would suggest (1024 tokens).
    expect(withImage).toBeLessThan(20);
  });

  it("does not count text contentBlocks (trigger.text is the authoritative text)", () => {
    // Only image-kind blocks contribute. Forward-compat for future media.
    const out = triggerTokens(
      JSON.stringify({
        kind: "human",
        text: "x",
        contentBlocks: [{ type: "text", text: "REDUNDANT IGNORED TEXT" }],
      }),
    );
    expect(out).toBe(triggerTokens(JSON.stringify({ kind: "human", text: "x" })));
  });
});

// ── renderTriggerForPrompt (M33.8b) ───────────────────────────────

describe("renderTriggerForPrompt", () => {
  it("returns empty string for an empty trigger", () => {
    expect(renderTriggerForPrompt(JSON.stringify({ kind: "human", text: "" }))).toBe("");
  });

  it("returns the trigger text verbatim when no contentBlocks", () => {
    expect(renderTriggerForPrompt(JSON.stringify({ kind: "human", text: "hello" }))).toBe("hello");
  });

  it("appends image placeholders for attached images", () => {
    const out = renderTriggerForPrompt(
      JSON.stringify({
        kind: "human",
        text: "compare these",
        contentBlocks: [
          { type: "image", media_type: "image/png", data: "A".repeat(4096) },
          { type: "image", media_type: "image/jpeg", data: "B".repeat(8192) },
        ],
      }),
    );
    expect(out.split("\n\n")).toEqual([
      "compare these",
      "[image: image/png, 3 KB]",
      "[image: image/jpeg, 6 KB]",
    ]);
  });

  it("emits only placeholders when text is empty (compressor still sees the attachments)", () => {
    const out = renderTriggerForPrompt(
      JSON.stringify({
        kind: "human",
        text: "",
        contentBlocks: [{ type: "image", media_type: "image/png", data: "A".repeat(4096) }],
      }),
    );
    expect(out).toBe("[image: image/png, 3 KB]");
  });
});
