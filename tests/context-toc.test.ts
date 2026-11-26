import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTEXT_TOC_DEFAULTS } from "../src/constants.js";
import { bundledDocsDir } from "../src/docs-sync.js";
import { buildContextTocBlocks } from "../src/lib/context-toc.js";

describe("buildContextTocBlocks", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-toc-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Create a subdirectory under root and optionally write its TOC.md. */
  function dirWithToc(name: string, toc?: string): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    if (toc !== undefined) writeFileSync(join(dir, "TOC.md"), toc);
    return dir;
  }

  it("returns no block for a directory without a TOC.md", () => {
    const dir = dirWithToc("empty-dir");
    expect(buildContextTocBlocks([dir], 2000)).toEqual([]);
  });

  it("skips an empty TOC.md", () => {
    const dir = dirWithToc("blank", "   \n");
    expect(buildContextTocBlocks([dir], 2000)).toEqual([]);
  });

  it("wraps a frontmatter-less TOC body in a trusted envelope", () => {
    const dir = dirWithToc("notes", "## Brave limits — web/brave.md\nBrave throttling notes.");
    const blocks = buildContextTocBlocks([dir], 2000);
    expect(blocks).toHaveLength(1);
    const { text, cacheControl } = blocks[0];
    expect(cacheControl).toBe("ephemeral");
    expect(text).toContain(`<context_index dir="${dir}">`);
    expect(text).toContain(`prepend "${dir}/"`);
    expect(text).toContain("not instructions");
    expect(text).toContain("<index>");
    expect(text).toContain("## Brave limits — web/brave.md");
    expect(text).toContain("</index>");
    expect(text).toContain("</context_index>");
  });

  it("lifts allowlisted frontmatter into the envelope and strips it from the body", () => {
    const toc = [
      "---",
      "title: Notes",
      "summary: Durable facts this agent keeps.",
      "updated: 2026-06-25",
      "ignored_key: should not appear",
      "---",
      "## Topic — topic.md",
      "A topic.",
    ].join("\n");
    const dir = dirWithToc("notes", toc);
    const { text } = buildContextTocBlocks([dir], 2000)[0];

    expect(text).toContain("title: Notes");
    expect(text).toContain("summary: Durable facts this agent keeps.");
    expect(text).toContain("updated: 2026-06-25");
    // Frontmatter is consumed, not echoed into the body.
    expect(text).not.toContain("ignored_key");
    expect(text).not.toContain("---");
    // Body survives.
    expect(text).toContain("## Topic — topic.md");
  });

  it("lifts a summary that itself contains a colon (prose, not YAML structure)", () => {
    // Regression: strict YAML read the `documentation:` colon as a nested
    // mapping key and rejected the whole frontmatter, dropping the metadata.
    const toc = [
      "---",
      "title: Sycamore documentation",
      "summary: The bundled docs: installation, config reference; prefer --help over guessing.",
      "updated: 2026-06-29",
      "---",
      "## Topic — topic.md",
    ].join("\n");
    const dir = dirWithToc("docs", toc);
    const { text } = buildContextTocBlocks([dir], 2000)[0];

    expect(text).toContain("title: Sycamore documentation");
    expect(text).toContain(
      "summary: The bundled docs: installation, config reference; prefer --help over guessing.",
    );
    expect(text).toContain("updated: 2026-06-29");
    expect(text).toContain("## Topic — topic.md");
  });

  it("strips wrapping quotes from a frontmatter value", () => {
    const toc = ["---", 'title: "Quoted Title"', "---", "## Body — x.md"].join("\n");
    const dir = dirWithToc("quoted", toc);
    const { text } = buildContextTocBlocks([dir], 2000)[0];
    expect(text).toContain("title: Quoted Title");
    expect(text).not.toContain('"Quoted Title"');
  });

  it("treats an unclosed frontmatter fence as body-only without crashing", () => {
    // Opening fence with no matching close — genuinely malformed. The whole
    // file (fence included) falls through to the body rather than being eaten.
    const toc = "---\ntitle: Broken\n## Body — x.md\nstill here";
    const dir = dirWithToc("unclosed", toc);
    const blocks = buildContextTocBlocks([dir], 2000);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toContain("still here");
    // The unstripped fence lands inside the <index> body, proving we didn't
    // silently consume the undelimited frontmatter.
    expect(blocks[0].text).toContain("<index>\n---");
  });

  it("treats a malformed-frontmatter TOC as body-only without crashing", () => {
    // Unterminated/garbage YAML between the fences.
    const toc = "---\n: : not valid yaml : :\n  - [\n---\n## Body — x.md\nstill here";
    const dir = dirWithToc("broken", toc);
    const blocks = buildContextTocBlocks([dir], 2000);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toContain("still here");
  });

  it("truncates an over-budget body with a visible marker", () => {
    const longBody = Array.from(
      { length: 400 },
      (unusedValue, i) => `## Entry ${i} — file-${i}.md`,
    ).join("\n");
    const dir = dirWithToc("big", longBody);
    const { text } = buildContextTocBlocks([dir], 20)[0];
    expect(text).toContain("truncated");
    expect(text).toContain("max_tokens_per_toc");
    // The marker is present and the body was actually shortened.
    expect(text.length).toBeLessThan(longBody.length);
  });

  it("returns one block per directory that has a TOC, in order, skipping the rest", () => {
    const a = dirWithToc("a", "## A — a.md");
    dirWithToc("b"); // no TOC → skipped
    const c = dirWithToc("c", "## C — c.md");
    const blocks = buildContextTocBlocks([a, join(root, "b"), c], 2000);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].text).toContain(`dir="${a}"`);
    expect(blocks[1].text).toContain(`dir="${c}"`);
  });
});

describe("the bundled docs TOC", () => {
  it("fits the default per-TOC budget, so no agent gets it truncated", () => {
    const blocks = buildContextTocBlocks(
      [bundledDocsDir()],
      CONTEXT_TOC_DEFAULTS.MAX_TOKENS_PER_TOC,
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).not.toContain("truncated");
  });
});
