import { describe, it, expect } from "vitest";
import { parseStdoutEnvelope } from "../src/tools/shell-exec/stdout-envelope.js";

describe("parseStdoutEnvelope — accepted envelopes", () => {
  it("adopts a text-only envelope", () => {
    const stdout = JSON.stringify({
      _sycamore_content: [{ type: "text", text: "captured at 14:30" }],
    });
    expect(parseStdoutEnvelope(stdout)).toEqual([{ type: "text", text: "captured at 14:30" }]);
  });

  it("adopts an image-only envelope", () => {
    const stdout = JSON.stringify({
      _sycamore_content: [{ type: "image", media_type: "image/jpeg", data: "abc123" }],
    });
    expect(parseStdoutEnvelope(stdout)).toEqual([
      { type: "image", media_type: "image/jpeg", data: "abc123" },
    ]);
  });

  it("adopts a mixed text + image envelope, preserving order", () => {
    const stdout = JSON.stringify({
      _sycamore_content: [
        { type: "text", text: "webcam frame" },
        { type: "image", media_type: "image/png", data: "ZGF0YQ==" },
        { type: "text", text: "lighting was poor" },
      ],
    });
    expect(parseStdoutEnvelope(stdout)).toEqual([
      { type: "text", text: "webcam frame" },
      { type: "image", media_type: "image/png", data: "ZGF0YQ==" },
      { type: "text", text: "lighting was poor" },
    ]);
  });

  it("accepts an empty content array (helper explicitly returned no blocks)", () => {
    const stdout = JSON.stringify({ _sycamore_content: [] });
    expect(parseStdoutEnvelope(stdout)).toEqual([]);
  });

  it("tolerates surrounding whitespace and trailing newlines around the JSON", () => {
    const stdout = `  \n${JSON.stringify({
      _sycamore_content: [{ type: "text", text: "ok" }],
    })}\n  `;
    expect(parseStdoutEnvelope(stdout)).toEqual([{ type: "text", text: "ok" }]);
  });

  it("ignores extra unrecognised fields on a recognised block (forward-compatible passthrough)", () => {
    // A text block with an extra `language` hint, for example — we
    // validate the required fields, copy what we recognise, and drop
    // the rest. Future block-extensions don't break older parsers.
    const stdout = JSON.stringify({
      _sycamore_content: [{ type: "text", text: "hi", language: "en" }],
    });
    expect(parseStdoutEnvelope(stdout)).toEqual([{ type: "text", text: "hi" }]);
  });
});

describe("parseStdoutEnvelope — fallback (returns undefined)", () => {
  it("falls back on empty stdout", () => {
    expect(parseStdoutEnvelope("")).toBeUndefined();
  });

  it("falls back on plain text output", () => {
    expect(parseStdoutEnvelope("hello world\n")).toBeUndefined();
  });

  it("falls back on diagnostic chatter that prefixes the JSON", () => {
    // A helper that prints "starting..." before the envelope breaks
    // the contract — the envelope must be the entire stdout. The
    // helper should send diagnostics to stderr instead.
    const stdout = `starting...\n${JSON.stringify({
      _sycamore_content: [{ type: "text", text: "x" }],
    })}\n`;
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back on valid JSON that is not an object (array)", () => {
    expect(parseStdoutEnvelope("[1, 2, 3]")).toBeUndefined();
  });

  it("falls back on valid JSON that is not an object (string)", () => {
    expect(parseStdoutEnvelope('"a string"')).toBeUndefined();
  });

  it("falls back on valid JSON that is not an object (null)", () => {
    expect(parseStdoutEnvelope("null")).toBeUndefined();
  });

  it("falls back on an object that doesn't carry the marker key", () => {
    const stdout = JSON.stringify({ output: "hi" });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back when the marker key is present but extra keys are too (strict single-key)", () => {
    const stdout = JSON.stringify({
      _sycamore_content: [{ type: "text", text: "x" }],
      meta: "leak",
    });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back when the marker value is not an array", () => {
    expect(parseStdoutEnvelope(JSON.stringify({ _sycamore_content: "oops" }))).toBeUndefined();
    expect(parseStdoutEnvelope(JSON.stringify({ _sycamore_content: { x: 1 } }))).toBeUndefined();
    expect(parseStdoutEnvelope(JSON.stringify({ _sycamore_content: null }))).toBeUndefined();
  });

  it("falls back on an unrecognised block type", () => {
    const stdout = JSON.stringify({
      _sycamore_content: [{ type: "audio", media_type: "audio/wav", data: "..." }],
    });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back on a text block missing the text field", () => {
    const stdout = JSON.stringify({ _sycamore_content: [{ type: "text" }] });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back on a text block whose text field has the wrong type", () => {
    const stdout = JSON.stringify({ _sycamore_content: [{ type: "text", text: 42 }] });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back on an image block missing media_type", () => {
    const stdout = JSON.stringify({ _sycamore_content: [{ type: "image", data: "x" }] });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back on an image block missing data", () => {
    const stdout = JSON.stringify({
      _sycamore_content: [{ type: "image", media_type: "image/png" }],
    });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back when one of many entries is invalid (all-or-nothing)", () => {
    // Mixing a valid block with a malformed one disqualifies the
    // whole envelope. Helpers can't half-opt-in.
    const stdout = JSON.stringify({
      _sycamore_content: [
        { type: "text", text: "valid" },
        { type: "image", media_type: "image/png" }, // missing data
      ],
    });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back when an entry is not an object (primitive)", () => {
    const stdout = JSON.stringify({ _sycamore_content: ["plain string"] });
    expect(parseStdoutEnvelope(stdout)).toBeUndefined();
  });

  it("falls back on malformed JSON", () => {
    expect(parseStdoutEnvelope('{"_sycamore_content": [')).toBeUndefined();
    expect(parseStdoutEnvelope("{not json}")).toBeUndefined();
  });
});
