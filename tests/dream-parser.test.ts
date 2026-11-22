import { describe, it, expect } from "vitest";
import {
  matchBioHeading,
  parseDreamResponse,
  type BioContact,
} from "../src/memory/dream-executor.js";

describe("parseDreamResponse", () => {
  it("extracts long-term content under '## Long-term updates'", () => {
    const response = `## Long-term updates

### Sycamore Project
- Fact one (2026-04-14)
- Fact two (2026-04-14)

### Another topic
- Fact three
`;
    const parsed = parseDreamResponse(response);
    expect(parsed.longTerm).toContain("### Sycamore Project");
    expect(parsed.longTerm).toContain("- Fact one (2026-04-14)");
    expect(parsed.longTerm).toContain("### Another topic");
    expect(parsed.coreUpdates).toEqual([]);
    expect(parsed.bioUpdates.size).toBe(0);
  });

  it("extracts all three sections when present", () => {
    const response = `## Long-term updates

### Topic A
- Item A1

## Bio updates

### Paul
- Paul prefers terse replies

## Core updates

- Security rule: never log raw API keys
`;
    const parsed = parseDreamResponse(response);
    expect(parsed.longTerm).toContain("- Item A1");
    expect(parsed.bioUpdates.get("Paul")).toEqual(["- Paul prefers terse replies"]);
    expect(parsed.coreUpdates).toEqual(["- Security rule: never log raw API keys"]);
  });

  it("returns empty long-term when the section heading is missing", () => {
    // This is the historical-bug shape: the LLM emitted '# Long-term memory'
    // with '### Topic' headings but no '## Long-term updates' anchor. The
    // parser must return an empty long-term string so the executor's safety
    // belt can leave short-term in place rather than silently deleting it.
    const response = `# Long-term memory

### Sycamore Project
- Fact one (2026-04-14)
- Fact two (2026-04-14)
`;
    const parsed = parseDreamResponse(response);
    expect(parsed.longTerm).toBe("");
    expect(parsed.coreUpdates).toEqual([]);
    expect(parsed.bioUpdates.size).toBe(0);
  });

  it("is case-insensitive on section headings", () => {
    const response = `## LONG-TERM UPDATES

### Topic
- Item
`;
    const parsed = parseDreamResponse(response);
    expect(parsed.longTerm).toContain("### Topic");
  });

  it("returns empty structures for an empty response", () => {
    const parsed = parseDreamResponse("");
    expect(parsed.longTerm).toBe("");
    expect(parsed.coreUpdates).toEqual([]);
    expect(parsed.bioUpdates.size).toBe(0);
  });

  it("extracts bio updates grouped by contact", () => {
    const response = `## Bio updates

### Paul
- Attends The Woodley Business Club
- Owns headwall-hosting.com

### Alex
- Works on the branding-designer engagement
`;
    const parsed = parseDreamResponse(response);
    expect(parsed.bioUpdates.get("Paul")).toEqual([
      "- Attends The Woodley Business Club",
      "- Owns headwall-hosting.com",
    ]);
    expect(parsed.bioUpdates.get("Alex")).toEqual(["- Works on the branding-designer engagement"]);
  });
});

describe("matchBioHeading", () => {
  const contacts: BioContact[] = [
    { slug: "paul-faulkner", display_name: "Paul Faulkner", bio_path: "paul-faulkner.md" },
    { slug: "sam-lee", display_name: "Sam Lee", bio_path: null },
    { slug: "mark-thompson", display_name: "Mark Thompson", bio_path: "mark-thompson.md" },
    { slug: "mark-jones", display_name: "Mark Jones", bio_path: "mark-jones.md" },
  ];

  it("matches the full display name, ignoring case", () => {
    expect(matchBioHeading("paul faulkner", contacts)).toEqual({
      kind: "match",
      slug: "paul-faulkner",
      bioFile: "paul-faulkner.md",
    });
  });

  it("matches a slug used as the heading", () => {
    expect(matchBioHeading("sam-lee", contacts)).toEqual({
      kind: "match",
      slug: "sam-lee",
      bioFile: "sam-lee.md",
    });
  });

  it("matches a first name when only one contact has it", () => {
    expect(matchBioHeading("Paul", contacts)).toEqual({
      kind: "match",
      slug: "paul-faulkner",
      bioFile: "paul-faulkner.md",
    });
  });

  it("refuses a first name two contacts share", () => {
    expect(matchBioHeading("Mark", contacts)).toEqual({
      kind: "ambiguous",
      slugs: ["mark-thompson", "mark-jones"],
    });
  });

  it("prefers a full-name match over first names", () => {
    expect(matchBioHeading("Mark Jones", contacts)).toEqual({
      kind: "match",
      slug: "mark-jones",
      bioFile: "mark-jones.md",
    });
  });

  it("finds nothing for a name no contact has", () => {
    expect(matchBioHeading("Robin", contacts)).toEqual({ kind: "none" });
  });
});
