import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLongTermContext,
  dailyTimestamp,
  renderLongTermForDream,
  type LongTermCatalogConfig,
} from "../src/memory/long-term-catalog.js";

const NOW = new Date("2026-09-26T12:00:00.000Z");
const CONFIG: LongTermCatalogConfig = { pinBudgetTokens: 16_384, recentDailiesDays: 3 };

/** The dream's filename for a daily written at `iso`. */
function dailyName(iso: string): string {
  return `${iso.replace(/[:.]/g, "-")}-dream.md`;
}

describe("dailyTimestamp", () => {
  it("reads the time a daily was written from its slug", () => {
    expect(dailyTimestamp("2026-09-26T02-03-08-922Z-dream")?.toISOString()).toBe(
      "2026-09-26T02:03:08.922Z",
    );
  });

  it("returns undefined for a topic slug", () => {
    expect(dailyTimestamp("larkspur")).toBeUndefined();
  });
});

describe("buildLongTermContext", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "long-term-catalog-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns an empty block for an empty directory", () => {
    expect(buildLongTermContext(dir, CONFIG, new Map(), NOW).text).toBe("");
  });

  it("loads recent dailies in full and lists older ones by the topics they cover", () => {
    writeFileSync(join(dir, dailyName("2026-09-25T02:00:00.000Z")), "### Recent\n- Recent fact");
    writeFileSync(
      join(dir, dailyName("2026-07-05T02:00:00.000Z")),
      "### Larkspur onboarding\n- Old fact\n### Security digest\n- Another",
    );

    const context = buildLongTermContext(dir, CONFIG, new Map(), NOW);

    expect(context.recentDailies).toEqual(["2026-09-25T02-00-00-000Z-dream"]);
    expect(context.olderDailies).toEqual(["2026-07-05T02-00-00-000Z-dream"]);
    expect(context.text).toContain("Recent fact");
    expect(context.text).not.toContain("Old fact");
    expect(context.text).toContain(
      "Daily notes, 2026-07-05, not yet filed into topics: covers Larkspur onboarding; Security digest",
    );
  });

  it("lists a fresh core demotion file instead of loading it in full", () => {
    const name = dailyName("2026-09-26T02:00:00.000Z").replace(
      "-dream.md",
      "-core-demotion-dream.md",
    );
    writeFileSync(join(dir, name), "### Heads Up Mailer\n- Demoted fact");
    const context = buildLongTermContext(dir, CONFIG, new Map(), NOW);
    expect(context.recentDailies).toEqual([]);
    expect(context.olderDailies).toEqual([name.replace(".md", "")]);
    expect(context.text).not.toContain("Demoted fact");
  });

  it("with a zero-day window, lists every daily instead of loading it", () => {
    writeFileSync(join(dir, dailyName("2026-09-26T02:00:00.000Z")), "### Today\n- Fact");
    const context = buildLongTermContext(dir, { ...CONFIG, recentDailiesDays: 0 }, new Map(), NOW);
    expect(context.recentDailies).toEqual([]);
    expect(context.text).not.toContain("- Fact");
  });

  it("keeps pinned topics within budget, dropping the least-read to the index", () => {
    const body = "x".repeat(400); // ≈100 tokens each
    for (const slug of ["alpha", "beta", "gamma"]) {
      writeFileSync(join(dir, `${slug}.md`), `---\npinned: true\n---\n# ${slug}\n${body}`);
    }
    const reads = new Map([
      ["gamma", 9],
      ["beta", 5],
    ]);

    const context = buildLongTermContext(dir, { ...CONFIG, pinBudgetTokens: 210 }, reads, NOW);

    expect(context.pinnedLoaded).toEqual(["gamma", "beta"]);
    expect(context.pinnedOverBudget).toEqual(["alpha"]);
    // Rendered in slug order so read counts can't reshuffle the cached block.
    expect(context.text.indexOf("<!-- beta -->")).toBeLessThan(
      context.text.indexOf("<!-- gamma -->"),
    );
    expect(context.text).not.toContain("<!-- alpha -->");
  });

  it("produces identical text when only the read counts change", () => {
    for (const slug of ["alpha", "beta"]) {
      writeFileSync(join(dir, `${slug}.md`), `---\npinned: true\n---\n# ${slug}\nfact`);
    }
    const first = buildLongTermContext(dir, CONFIG, new Map([["alpha", 1]]), NOW).text;
    const second = buildLongTermContext(dir, CONFIG, new Map([["beta", 50]]), NOW).text;
    expect(second).toBe(first);
  });
});

describe("renderLongTermForDream", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "long-term-dream-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives the dream the topic index and recent notes, never topic contents", () => {
    writeFileSync(
      join(dir, "hosting.md"),
      "---\nsummary: The fleet\n---\n# Hosting\nTopic body fact",
    );
    writeFileSync(join(dir, dailyName("2026-09-25T02:00:00.000Z")), "### Recent\n- Recent fact");
    writeFileSync(join(dir, dailyName("2026-07-05T02:00:00.000Z")), "### Old\n- Old fact");

    const text = renderLongTermForDream(dir, CONFIG, NOW);

    expect(text).toContain("- `hosting` | Hosting: The fleet");
    expect(text).toContain("Recent fact");
    expect(text).toContain("Daily notes, 2026-07-05");
    expect(text).not.toContain("Topic body fact");
    expect(text).not.toContain("Old fact");
  });

  it("says so when long-term memory is empty", () => {
    expect(renderLongTermForDream(dir, CONFIG, NOW)).toMatch(/empty/);
  });
});
