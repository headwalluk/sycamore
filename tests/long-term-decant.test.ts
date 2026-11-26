import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { createTestDb } from "./helpers/db.js";
import {
  decantBatch,
  droppedIdentifiers,
  MAX_DAILY_FAILED_RUNS,
  parseSplitPlan,
  splitTopicIntoBlocks,
  parseRoutes,
  sanitiseTopicSlug,
  selectBatch,
  splitDailySections,
  type LongTermDecantConfig,
  type LongTermDecantDeps,
} from "../src/memory/long-term-decant.js";
import { parseFrontmatter } from "../src/catalog/frontmatter.js";
import { clearProviders, registerProvider, ModelProvider } from "../src/providers/base.js";
import type { ProviderCapabilities } from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse, StopReason } from "../src/providers/types.js";

// ── A scripted model ─────────────────────────────────────────────

interface ScriptedReply {
  text: string;
  stopReason?: StopReason;
}

/** Answers routing prompts with `route`, and merge prompts by topic slug. */
class ScriptedProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  requests: CanonicalRequest[] = [];
  constructor(
    private readonly route: ScriptedReply,
    private readonly merges: Record<string, ScriptedReply>,
    private readonly split: ScriptedReply = { text: "" },
  ) {
    super();
  }
  async send(req: CanonicalRequest): Promise<CanonicalResponse> {
    this.requests.push(req);
    const prompt = req.system[0].text;
    let reply: ScriptedReply;
    if (prompt.includes("<<<ROUTES>>>")) {
      reply = this.route;
    } else if (prompt.includes("<<<SPLIT>>>")) {
      reply = this.split;
    } else {
      const slug = prompt.match(/exactly as given: `([^`]+)`/)?.[1] ?? "";
      reply = this.merges[slug] ?? { text: "" };
    }
    return {
      provider: "anthropic",
      model: "claude-sonnet-5",
      content: [{ type: "text", text: reply.text }],
      stopReason: reply.stopReason ?? "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

function routes(json: unknown[]): ScriptedReply {
  return { text: `<<<ROUTES>>>\n${JSON.stringify(json)}\n<<<END>>>` };
}

function file(slug: string, title: string, summary: string, body: string): string {
  return `<<<FILE: ${slug}>>>\n---\ntitle: ${title}\nsummary: ${summary}\n---\n${body}\n<<<END>>>`;
}

const CONFIG: LongTermDecantConfig = {
  modelAlias: "code",
  temperature: 0.2,
  maxTokens: 16_384,
  maxDailyFiles: 0,
  decantBatchSize: 5,
  miscPromoteBullets: 10,
  topicMaxTokens: 3_072,
};

const DAILY = "2026-07-05T02-00-00-000Z-dream.md";
const DAILY_CONTENT =
  "### Hosting fleet\n- Added a new server.\n\n### SEO work\n- Ranked for Reading.";
const HOSTING_BEFORE =
  "---\npinned: true\n---\n# Hosting\n- The fleet runs Debian.\n- Backups run nightly.";

// ── Pure helpers ─────────────────────────────────────────────────

describe("decant helpers", () => {
  it("splits a daily into its ### sections, keeping stray leading text", () => {
    const sections = splitDailySections("stray line\n### A\n- a\n\n### B\n- b");
    expect(sections.map((s) => s.heading)).toEqual(["(untitled notes)", "A", "B"]);
    expect(sections[1].text).toBe("### A\n- a");
  });

  it("normalises topic names and refuses unsafe ones", () => {
    expect(sanitiseTopicSlug("`Hosting.md`")).toBe("hosting");
    expect(sanitiseTopicSlug("../etc")).toBeNull();
    expect(sanitiseTopicSlug("a/b")).toBeNull();
    expect(sanitiseTopicSlug("2026-07-05t02-00-00-000z-dream")).toBeNull();
  });

  it("parses a routing table covering every section once", () => {
    const parsed = parseRoutes(
      routes([
        { section: 1, topic: "hosting" },
        { section: 2, new_topic: { slug: "seo", title: "SEO" } },
        { section: 3, drop: "noise" },
      ]).text,
      3,
    );
    expect(parsed).toEqual([
      { section: 1, topic: "hosting" },
      { section: 2, newTopic: { slug: "seo", title: "SEO" } },
      { section: 3, drop: "noise" },
    ]);
  });

  it("rejects a routing table that misses, repeats or invents sections", () => {
    expect(() => parseRoutes(routes([{ section: 1, topic: "a" }]).text, 2)).toThrow(/1 of 2/);
    expect(() =>
      parseRoutes(
        routes([
          { section: 1, topic: "a" },
          { section: 1, topic: "b" },
        ]).text,
        2,
      ),
    ).toThrow(/twice/);
    expect(() => parseRoutes(routes([{ section: 5, topic: "a" }]).text, 1)).toThrow(/section 5/);
    expect(() => parseRoutes("not json", 1)).toThrow(/valid JSON/);
  });

  it("reports identifiers a merge dropped, ignoring ones it kept or reworded", () => {
    const before =
      "- Account has `role=editor` on https://example.com\n- Batch size lives in `STATE.md`";
    const after = "- Holds an `role=editor` account on https://example.com";
    expect(droppedIdentifiers(before, after)).toEqual(["STATE.md"]);
  });

  it("selects the oldest dailies only when over the keep threshold", () => {
    const names = ["b-dream.md", "a-dream.md", "topic.md", "c-dream.md"];
    expect(selectBatch(names, 3, 2).batch).toEqual([]);
    expect(selectBatch(names, 2, 2).batch).toEqual(["a-dream.md", "b-dream.md"]);
  });

  it("takes core demotion files even inside the keep window", () => {
    const names = ["a-dream.md", "b-core-demotion-dream.md", "c-dream.md"];
    expect(selectBatch(names, 14, 4).batch).toEqual(["b-core-demotion-dream.md"]);
    expect(selectBatch(names, 1, 4).batch).toEqual(names);
  });

  it("doesn't count core demotion files towards the keep window", () => {
    // Two plain dailies inside a window of two: a large core run's demotion
    // files must not push them out.
    const names = [
      "a-core-demotion-dream.md",
      "b-core-demotion-dream.md",
      "c-core-demotion-dream.md",
      "d-dream.md",
      "e-dream.md",
    ];
    expect(selectBatch(names, 2, 10).batch).toEqual([
      "a-core-demotion-dream.md",
      "b-core-demotion-dream.md",
      "c-core-demotion-dream.md",
    ]);
  });
});

// ── End to end ───────────────────────────────────────────────────

describe("decantBatch", () => {
  let dir: string;
  let deps: LongTermDecantDeps;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "decant-test-"));
    deps = {
      aliases: { code: "anthropic/claude-sonnet-5" },
      strategyName: "standard-2026-04",
      longTermDir: dir,
    };
    writeFileSync(join(dir, DAILY), DAILY_CONTENT);
    writeFileSync(join(dir, "hosting.md"), HOSTING_BEFORE);
    clearProviders();
  });
  afterEach(() => {
    clearProviders();
    rmSync(dir, { recursive: true, force: true });
  });

  const HOSTING_MERGED = file(
    "hosting",
    "Hosting",
    "Debian fleet, nightly backups, new server",
    "# Hosting\n- The fleet runs Debian.\n- Backups run nightly.\n- Added a new server.",
  );

  it("routes, merges one topic at a time, keeps the pin, and deletes the filed daily", async () => {
    const model = new ScriptedProvider(
      routes([
        { section: 1, topic: "hosting" },
        { section: 2, new_topic: { slug: "seo", title: "SEO" } },
      ]),
      {
        hosting: { text: HOSTING_MERGED },
        seo: {
          text: file("seo", "SEO", "Regional ranking for Reading", "# SEO\n- Ranked for Reading."),
        },
      },
    );
    registerProvider(model);

    const outcome = await decantBatch(deps, CONFIG);

    expect(outcome.status).toBe("decanted");
    expect(outcome.dailiesConsumed).toEqual([DAILY]);
    expect(outcome.topicsWritten.sort()).toEqual(["hosting.md", "seo.md"]);
    expect(existsSync(join(dir, DAILY))).toBe(false);

    const hosting = parseFrontmatter(readFileSync(join(dir, "hosting.md"), "utf-8"), "hosting.md");
    expect(hosting.fields.pinned).toBe("true"); // the operator's flag survives
    expect(hosting.fields.summary).toBe("Debian fleet, nightly backups, new server");
    expect(hosting.body).toContain("Added a new server.");

    // Every call was bounded to one daily or one topic, and asked for minimal thinking.
    expect(model.requests).toHaveLength(3);
    expect(model.requests.every((r) => r.thinking === "minimal")).toBe(true);
    const hostingMerge = model.requests.find((r) =>
      r.system[0].text.includes("exactly as given: `hosting`"),
    );
    expect(hostingMerge?.system[0].text).not.toContain("Ranked for Reading");
  });

  it("keeps a section whose merge shrinks the topic too far, and files the rest", async () => {
    registerProvider(
      new ScriptedProvider(
        routes([
          { section: 1, topic: "hosting" },
          { section: 2, new_topic: { slug: "seo", title: "SEO" } },
        ]),
        {
          hosting: { text: file("hosting", "Hosting", "x", "# H") }, // lost most of the topic
          seo: { text: file("seo", "SEO", "Reading", "# SEO\n- Ranked for Reading.") },
        },
      ),
    );

    const outcome = await decantBatch(deps, CONFIG);

    expect(outcome.status).toBe("partial");
    expect(outcome.sectionsLeft).toBe(1);
    expect(readFileSync(join(dir, "hosting.md"), "utf-8")).toBe(HOSTING_BEFORE);
    expect(readFileSync(join(dir, DAILY), "utf-8").trim()).toBe(
      "### Hosting fleet\n- Added a new server.",
    );
    expect(existsSync(join(dir, "seo.md"))).toBe(true);
  });

  it("leaves the daily untouched when routing fails", async () => {
    registerProvider(new ScriptedProvider({ text: "I think section 1 is about hosting." }, {}));
    const outcome = await decantBatch(deps, CONFIG);
    expect(outcome.status).toBe("error");
    expect(readFileSync(join(dir, DAILY), "utf-8")).toBe(DAILY_CONTENT);
  });

  it("never uses a merge reply that was cut off", async () => {
    registerProvider(
      new ScriptedProvider(
        routes([
          { section: 1, topic: "hosting" },
          { section: 2, drop: "noise" },
        ]),
        { hosting: { text: HOSTING_MERGED, stopReason: "max_tokens" } },
      ),
    );
    const outcome = await decantBatch(deps, CONFIG);
    expect(outcome.status).toBe("partial");
    expect(outcome.sectionsDropped).toBe(1);
    expect(readFileSync(join(dir, "hosting.md"), "utf-8")).toBe(HOSTING_BEFORE);
  });

  it("writes a split into a new topic, but refuses one that lands on another topic", async () => {
    writeFileSync(join(dir, "seo.md"), "# SEO\n- Existing SEO fact.");
    const split =
      HOSTING_MERGED +
      "\n\n" +
      file("hosting-backups", "Hosting backups", "Nightly backups", "# Backups\n- Nightly.");
    registerProvider(
      new ScriptedProvider(
        routes([
          { section: 1, topic: "hosting" },
          { section: 2, drop: "noise" },
        ]),
        { hosting: { text: split } },
      ),
    );
    await decantBatch(deps, CONFIG);
    expect(existsSync(join(dir, "hosting-backups.md"))).toBe(true);

    // A second run whose split collides with the existing seo topic is refused.
    writeFileSync(join(dir, DAILY), "### Hosting fleet\n- Another server.");
    clearProviders();
    registerProvider(
      new ScriptedProvider(routes([{ section: 1, topic: "hosting" }]), {
        hosting: {
          text: HOSTING_MERGED + "\n\n" + file("seo", "SEO", "clobbered", "# SEO\n- Gone."),
        },
      }),
    );
    const outcome = await decantBatch(deps, CONFIG);
    expect(outcome.status).toBe("partial");
    expect(readFileSync(join(dir, "seo.md"), "utf-8")).toContain("Existing SEO fact.");
  });

  it("skips when no more than maxDailyFiles dailies are waiting", async () => {
    const outcome = await decantBatch(deps, { ...CONFIG, maxDailyFiles: 5 });
    expect(outcome.status).toBe("skipped-ineligible");
  });
});

// ── Enforced splits and the retry limit ──────────────────────────

describe("splitting oversized topics", () => {
  it("cuts a topic into blocks by sub-heading, dropping the H1", () => {
    const blocks = splitTopicIntoBlocks("# VT\nIntro line\n### API\n- a\n## CRM\n- b", 1000);
    expect(blocks.map((b) => b.heading)).toEqual(["(introduction)", "API", "CRM"]);
    expect(blocks[1].text).toBe("### API\n- a");
  });

  it("cuts a single oversized section into parts, labelling the continuation", () => {
    const body =
      "# Big\n### Log\n" +
      Array.from({ length: 40 }, (unusedValue, i) => `- entry ${i} ${"x".repeat(30)}`).join("\n");
    const blocks = splitTopicIntoBlocks(body, 120);
    expect(blocks.length).toBeGreaterThan(2);
    expect(blocks[1].text.startsWith("### Log (continued)")).toBe(true);
    expect(blocks.map((b) => b.text).join("\n")).toContain("entry 39");
  });

  it("rejects a plan that misses, repeats or reuses names", () => {
    const plan = (obj: unknown): string => `<<<SPLIT>>>${JSON.stringify(obj)}<<<END>>>`;
    const keep = { title: "VT", summary: "core", blocks: [1] };
    const good = { keep, new: [{ slug: "vt-api", title: "API", summary: "api", blocks: [2] }] };
    expect(parseSplitPlan(plan(good), 2, "vt", new Set()).new[0].slug).toBe("vt-api");
    expect(() => parseSplitPlan(plan(good), 3, "vt", new Set())).toThrow(/2 of 3/);
    expect(() => parseSplitPlan(plan(good), 2, "vt", new Set(["vt-api"]))).toThrow(/taken/);
    expect(() =>
      parseSplitPlan(plan({ keep, new: [{ ...good.new[0], slug: "vt" }] }), 2, "vt", new Set()),
    ).toThrow(/taken/);
    expect(() =>
      parseSplitPlan(
        plan({ keep: { ...keep, blocks: [1, 2] }, new: good.new }),
        2,
        "vt",
        new Set(),
      ),
    ).toThrow(/twice/);
    expect(() => parseSplitPlan(plan({ keep, new: [] }), 1, "vt", new Set())).toThrow(/new/);
  });
});

describe("decantBatch with oversized topics and failures", () => {
  let dir: string;
  let deps: LongTermDecantDeps;
  const SMALL_CAP: LongTermDecantConfig = { ...CONFIG, topicMaxTokens: 100 }; // threshold 150

  // ≈ 200 tokens: over the 150 threshold, in three sections small enough to stay whole.
  const BIG_TOPIC =
    "---\npinned: true\n---\n# Hosting\n### Fleet\n" +
    "- fleet ".repeat(30) +
    "\n### Backups\n" +
    "- backup ".repeat(30) +
    "\n### Costs\n" +
    "- cost ".repeat(30);

  const SPLIT_PLAN = `<<<SPLIT>>>${JSON.stringify({
    keep: { title: "Hosting", summary: "Fleet and costs", blocks: [1, 3] },
    new: [
      {
        slug: "hosting-backups",
        title: "Hosting backups",
        summary: "Nightly backups",
        blocks: [2],
      },
    ],
  })}<<<END>>>`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "decant-split-test-"));
    deps = {
      aliases: { code: "anthropic/claude-sonnet-5" },
      strategyName: "standard-2026-04",
      longTermDir: dir,
    };
    clearProviders();
  });
  afterEach(() => {
    clearProviders();
    rmSync(dir, { recursive: true, force: true });
  });

  it("splits an oversized topic by plan, moving text verbatim and keeping the pin", async () => {
    writeFileSync(join(dir, "hosting.md"), BIG_TOPIC);
    registerProvider(new ScriptedProvider({ text: "" }, {}, { text: SPLIT_PLAN }));

    const outcome = await decantBatch(deps, SMALL_CAP, { force: true });

    expect(outcome.topicsSplit).toEqual(["hosting"]);
    const kept = parseFrontmatter(readFileSync(join(dir, "hosting.md"), "utf-8"), "hosting.md");
    const moved = readFileSync(join(dir, "hosting-backups.md"), "utf-8");
    expect(kept.fields.pinned).toBe("true");
    expect(kept.fields.summary).toBe("Fleet and costs");
    expect(kept.body).toContain("### Fleet");
    expect(kept.body).not.toContain("### Backups");
    expect(moved).toContain("- backup - backup");
    expect(moved).toContain("summary: Nightly backups");
  });

  it("splits instead of merging when a merge would push a topic past the threshold", async () => {
    // ≈ 120 tokens: under the 150 threshold alone, so the proactive pass leaves it.
    const medium =
      "# Hosting\n### Fleet\n" +
      "- fleet ".repeat(18) +
      "\n### Backups\n" +
      "- backup ".repeat(18) +
      "\n### Costs\n" +
      "- cost ".repeat(18);
    writeFileSync(join(dir, "hosting.md"), medium);
    // ≈ 60 tokens incoming: together they pass the threshold.
    writeFileSync(join(dir, DAILY), "### Hosting fleet\n" + "- new server ".repeat(18));
    const model = new ScriptedProvider(
      routes([{ section: 1, topic: "hosting" }]),
      {},
      { text: SPLIT_PLAN },
    );
    registerProvider(model);

    const outcome = await decantBatch(deps, SMALL_CAP, { force: true });

    expect(outcome.topicsSplit).toEqual(["hosting"]);
    expect(outcome.sectionsLeft).toBe(1); // waits for the next run's routing
    expect(existsSync(join(dir, DAILY))).toBe(true);
    const mergeRequests = model.requests.filter(
      (r) =>
        !r.system[0].text.includes("<<<ROUTES>>>") && !r.system[0].text.includes("<<<SPLIT>>>"),
    );
    expect(mergeRequests).toHaveLength(0);
    expect(outcome.dailiesSetAside).toEqual([]); // deferring isn't a failure
  });

  describe("the retry limit", () => {
    let db: Knex;

    beforeEach(async () => {
      db = await createTestDb();
      deps = { ...deps, db };
      writeFileSync(join(dir, DAILY), "### Hosting fleet\n- Added a new server.");
    });
    afterEach(async () => {
      await db.destroy();
    });

    it(`sets a daily aside after ${MAX_DAILY_FAILED_RUNS} failed runs, and retries it on request`, async () => {
      registerProvider(new ScriptedProvider({ text: "not a routing table" }, {}));

      for (let run = 1; run <= MAX_DAILY_FAILED_RUNS; run += 1) {
        await decantBatch(deps, CONFIG, { force: true });
      }
      const blocked = await decantBatch(deps, CONFIG, { force: true });
      expect(blocked.dailiesSetAside).toEqual([DAILY]);
      expect(blocked.status).toBe("skipped-ineligible"); // nothing left to try

      const retried = await decantBatch(deps, CONFIG, { force: true, retrySetAside: true });
      expect(retried.status).toBe("error"); // it was attempted again
    });
  });
});
