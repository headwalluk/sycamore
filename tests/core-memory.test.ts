import { describe, expect, it } from "vitest";
import {
  appendUnfiled,
  parseCore,
  refileSection,
  renderCore,
  splitBullets,
} from "../src/memory/core-memory.js";

const CORE = `# Core memory

Durable facts.

## Email <!-- keep -->

- Zee's address is zee@example.org.

## Paul's websites

- example.com runs WordPress.
- Heads Up Mailer queues through Redis,
  with three retries.
  - nested detail
`;

describe("splitBullets", () => {
  it("keeps wrapped lines and nested bullets with their parent", () => {
    expect(splitBullets("- one\n  more\n- two\n\n- three")).toEqual([
      "- one\n  more",
      "- two",
      "- three",
    ]);
  });

  it("keeps text before the first bullet as a bullet of its own", () => {
    expect(splitBullets("Intro line.\n- one")).toEqual(["Intro line.", "- one"]);
  });
});

describe("parseCore / renderCore", () => {
  it("reads the preamble, sections, keep markers and unfiled bullets", () => {
    const doc = parseCore(`${CORE}\n## Unfiled\n\n- new fact\n`);
    expect(doc.preamble).toBe("# Core memory\n\nDurable facts.");
    expect(doc.sections.map((s) => [s.heading, s.keep])).toEqual([
      ["Email", true],
      ["Paul's websites", false],
    ]);
    expect(doc.unfiled).toEqual(["- new fact"]);
  });

  it("round-trips a core without changing it on the second render", () => {
    const once = renderCore(parseCore(CORE));
    expect(renderCore(parseCore(once))).toBe(once);
    expect(once).toContain("## Email <!-- keep -->");
  });

  it("gathers every Unfiled section, wherever it is, into one at the end", () => {
    const doc = parseCore("# Core\n\n## Unfiled\n\n- a\n\n## Email\n\n- b\n\n## unfiled\n\n- c\n");
    expect(doc.unfiled).toEqual(["- a", "- c"]);
    expect(renderCore(doc)).toBe("# Core\n\n## Email\n\n- b\n\n## Unfiled\n\n- a\n- c\n");
  });
});

describe("appendUnfiled", () => {
  it("creates the Unfiled section at the end when there isn't one", () => {
    const out = appendUnfiled(CORE, ["- fresh"]);
    expect(out.endsWith("\n\n## Unfiled\n\n- fresh\n")).toBe(true);
    expect(out.startsWith(CORE.trimEnd())).toBe(true);
  });

  it("appends under an existing trailing Unfiled section without touching the rest", () => {
    const first = appendUnfiled(CORE, ["- one"]);
    expect(appendUnfiled(first, ["- two"])).toBe(`${first.trimEnd()}\n- two\n`);
  });

  it("moves the facts into an Unfiled section that isn't last", () => {
    const content = "# Core\n\n## Unfiled\n\n- old\n\n## Email\n\n- e\n";
    expect(parseCore(appendUnfiled(content, ["- new"])).unfiled).toEqual(["- old", "- new"]);
  });

  it("leaves the content alone when there's nothing to add", () => {
    expect(appendUnfiled(CORE, [])).toBe(CORE);
  });
});

describe("refileSection", () => {
  it("moves a section's bullets into Unfiled, case-insensitively", () => {
    const doc = parseCore(refileSection(CORE, "paul's WEBSITES"));
    expect(doc.sections.map((s) => s.heading)).toEqual(["Email"]);
    expect(doc.unfiled).toHaveLength(2);
    expect(doc.unfiled[1]).toContain("nested detail");
  });

  it("refuses a missing section, naming the ones there are", () => {
    expect(() => refileSection(CORE, "Nope")).toThrow(/"Email", "Paul's websites"/);
  });

  it("refuses a keep-marked section", () => {
    expect(() => refileSection(CORE, "Email")).toThrow(/keep/);
  });
});
