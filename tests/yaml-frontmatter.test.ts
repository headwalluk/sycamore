import { describe, it, expect } from "vitest";
import { parseYamlFrontmatter } from "../src/lib/yaml-frontmatter.js";

describe("parseYamlFrontmatter", () => {
  it("returns empty data and the whole text when there is no frontmatter", () => {
    const result = parseYamlFrontmatter("# Title\n\nBody.\n");
    expect(result).toEqual({ data: {}, content: "# Title\n\nBody.\n" });
  });

  it("parses a YAML mapping and returns the body after the closing fence", () => {
    const raw = "---\ndescription: Does a thing\nversion: 1.2.0\n---\n# Title\n";
    const result = parseYamlFrontmatter(raw);
    expect(result.data).toEqual({ description: "Does a thing", version: "1.2.0" });
    expect(result.content).toBe("# Title\n");
  });

  it("parses nested structures", () => {
    const raw = "---\ninputs:\n  - name: url\n    required: true\nsecrets: [api_key]\n---\n";
    const result = parseYamlFrontmatter(raw);
    expect(result.data).toEqual({
      inputs: [{ name: "url", required: true }],
      secrets: ["api_key"],
    });
  });

  it("treats empty frontmatter as no data", () => {
    expect(parseYamlFrontmatter("---\n---\nBody").data).toEqual({});
  });

  it("treats comment-only frontmatter as no data", () => {
    expect(parseYamlFrontmatter("---\n# nothing yet\n\n---\nBody").data).toEqual({});
  });

  it("leaves dates as strings", () => {
    expect(parseYamlFrontmatter("---\nupdated: 2026-10-11\n---\n").data).toEqual({
      updated: "2026-10-11",
    });
  });

  it("handles CRLF line endings and a byte-order mark", () => {
    const raw = "﻿---\r\ndescription: Windows\r\n---\r\nBody\r\n";
    const result = parseYamlFrontmatter(raw);
    expect(result.data).toEqual({ description: "Windows" });
    expect(result.content.trim()).toBe("Body");
  });

  it("does not treat a horizontal rule of four dashes as a fence", () => {
    const result = parseYamlFrontmatter("----\nnot: yaml\n");
    expect(result.data).toEqual({});
  });

  it("throws when the opening fence is never closed", () => {
    expect(() => parseYamlFrontmatter("---\ndescription: x\n# Title\n")).toThrow(/no closing/);
  });

  it("throws on malformed YAML", () => {
    expect(() => parseYamlFrontmatter("---\ndescription: [unclosed\n---\n")).toThrow();
  });

  it("throws when the frontmatter is a list rather than a mapping", () => {
    expect(() => parseYamlFrontmatter("---\n- a\n- b\n---\n")).toThrow(
      /must be a YAML mapping, got a list/,
    );
  });
});
