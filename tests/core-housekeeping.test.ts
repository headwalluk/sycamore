import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { createTestDb } from "./helpers/db.js";
import {
  registerProvider,
  clearProviders,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { AliasMap } from "../src/providers/aliases.js";
import type { CanonicalRequest, CanonicalResponse, StopReason } from "../src/providers/types.js";
import { parseCore } from "../src/memory/core-memory.js";
import { CORE_DEMOTION_FILE_SUFFIX } from "../src/memory/long-term-catalog.js";
import {
  demotionBlocks,
  extractCoreEntities,
  missingEntities,
  parseCoreRoutes,
  parseDemotionPlan,
  renderDemotion,
  tidyCore,
  type CoreHousekeepingConfig,
  type CoreHousekeepingDeps,
} from "../src/memory/core-housekeeping-executor.js";

// ── Stub provider: replies by which step is asking ───────────────

type StepName = "route" | "merge" | "demote";

interface StubReply {
  text: string;
  stopReason?: StopReason;
}

class StubProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  readonly requests: { step: StepName; req: CanonicalRequest }[] = [];
  constructor(private readonly replies: Partial<Record<StepName, StubReply | Error>>) {
    super();
  }
  async send(req: CanonicalRequest): Promise<CanonicalResponse> {
    const instruction = String(req.messages[0]?.content ?? "");
    const step: StepName = instruction.startsWith("Sort")
      ? "route"
      : instruction.startsWith("Merge")
        ? "merge"
        : "demote";
    this.requests.push({ step, req });
    const reply = this.replies[step];
    if (!reply) throw new Error(`stub has no reply for the ${step} step`);
    if (reply instanceof Error) throw reply;
    return {
      provider: "anthropic",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text: reply.text }],
      stopReason: reply.stopReason ?? "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

const ALIASES: AliasMap = { fast: "anthropic/claude-haiku-4-5" };
const STRATEGY = "standard-2026-04";

function config(budgetTokens = 10_000): CoreHousekeepingConfig {
  return {
    modelAlias: "fast",
    temperature: 0.2,
    maxTokens: 8192,
    budgetTokens,
    unfiledBatchSize: 40,
  };
}

// ── Pure helpers ─────────────────────────────────────────────────

describe("extractCoreEntities", () => {
  it("pulls distinct, lowercased emails and normalised URLs", () => {
    const content = `# Core memory

- Email zee@Example.org and again zee@example.org.
- See https://Example.com/api/ and https://example.com/api (same after normalising).
- Repo https://github.com/headwalluk/site-walker.
`;
    const e = extractCoreEntities(content);
    expect(e.emails).toEqual(["zee@example.org"]);
    expect(e.urls.sort()).toEqual(
      ["https://example.com/api", "https://github.com/headwalluk/site-walker"].sort(),
    );
  });
});

describe("missingEntities", () => {
  it("lists the emails and URLs that a rewrite lost", () => {
    const before = "- paul@example.org\n- https://sys.example.com/api/v1/hosts/";
    expect(missingEntities(before, "- https://sys.example.com/api/v1/hosts")).toEqual([
      "email paul@example.org",
    ]);
    expect(missingEntities(before, before)).toEqual([]);
  });
});

describe("parseCoreRoutes", () => {
  const headings = ["Email", "Security"];

  it("maps each fact to a section, a new section, long-term, or a drop", () => {
    const reply = `<<<ROUTES>>>[
      {"bullet":1,"section":"Email"},
      {"bullet":2,"new_section":"Fleet"},
      {"bullet":3,"demote":"Heads Up Mailer"},
      {"bullet":4,"drop":"one-off status"}
    ]<<<END>>>`;
    expect(parseCoreRoutes(reply, 4, headings)).toEqual([
      { bullet: 1, section: "Email" },
      { bullet: 2, newSection: "Fleet" },
      { bullet: 3, demote: "Heads Up Mailer" },
      { bullet: 4, drop: "one-off status" },
    ]);
  });

  it("treats an unknown section as new and a 'new' section that exists as existing", () => {
    const reply = `[{"bullet":1,"section":"Brand New"},{"bullet":2,"new_section":"security"}]`;
    expect(parseCoreRoutes(reply, 2, headings)).toEqual([
      { bullet: 1, newSection: "Brand New" },
      { bullet: 2, section: "Security" },
    ]);
  });

  it("ignores index annotations the model copied into a section name", () => {
    const reply = `[{"bullet":1,"section":"Email (permanent)"},{"bullet":2,"section":"Security | ≈120 tokens"},{"bullet":3,"new_section":"Fleet | permanent"}]`;
    expect(parseCoreRoutes(reply, 3, headings)).toEqual([
      { bullet: 1, section: "Email" },
      { bullet: 2, section: "Security" },
      { bullet: 3, newSection: "Fleet" },
    ]);
  });

  it("throws unless every fact is routed exactly once", () => {
    expect(() => parseCoreRoutes(`[{"bullet":1,"section":"Email"}]`, 2, headings)).toThrow(
      /covers 1 of 2/,
    );
    expect(() =>
      parseCoreRoutes(`[{"bullet":1,"section":"Email"},{"bullet":1,"drop":"x"}]`, 2, headings),
    ).toThrow(/twice/);
    expect(() => parseCoreRoutes(`[{"bullet":3,"section":"Email"}]`, 2, headings)).toThrow(
      /fact 3 of 2/,
    );
    expect(() => parseCoreRoutes("not json", 1, headings)).toThrow(/valid JSON/);
  });
});

describe("demotionBlocks", () => {
  it("offers every section not marked keep, and cuts big ones into parts", () => {
    const long = Array.from({ length: 6 }, (unusedValue, i) => `- fact ${i} ${"word ".repeat(40)}`);
    const doc = parseCore(`# Core memory

## Email <!-- keep -->

- keep me

## Projects

${long.join("\n")}

## Small

- tiny
`);
    const blocks = demotionBlocks(doc, 120);
    expect(blocks.some((b) => b.heading.startsWith("Email"))).toBe(false);
    const projectParts = blocks.filter((b) => b.heading.startsWith("Projects"));
    expect(projectParts.length).toBeGreaterThan(1);
    expect(projectParts[0].heading).toBe("Projects (part 1)");
    expect(projectParts.flatMap((b) => b.bulletIndexes)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(blocks.find((b) => b.heading === "Small")?.text).toBe("- tiny");
  });
});

describe("parseDemotionPlan", () => {
  it("returns the chosen blocks in order and rejects bad plans", () => {
    expect(parseDemotionPlan(`<<<DEMOTE>>>{"demote":[3,1]}<<<END>>>`, 3)).toEqual([1, 3]);
    expect(() => parseDemotionPlan(`{"demote":[]}`, 3)).toThrow(/moves nothing/);
    expect(() => parseDemotionPlan(`{"demote":[4]}`, 3)).toThrow(/block 4 of 3/);
    expect(() => parseDemotionPlan(`{"demote":[1,1]}`, 3)).toThrow(/twice/);
  });
});

describe("renderDemotion", () => {
  it("writes one ### heading per group, as a daily does", () => {
    expect(renderDemotion([{ heading: "Mailer", text: "- a\n- b" }])).toBe(
      "### Mailer\n- a\n- b\n",
    );
  });
});

// ── tidyCore (stub provider, temp files, test DB) ────────────────

describe("tidyCore", () => {
  let db: Knex;
  let dir: string;
  let corePath: string;
  let longTermDir: string;

  const CORE = `# Core memory

Durable facts.

## Email <!-- keep -->

- Zee's address is zee@example.org.

## Projects

- Heads Up Mailer queues through Redis.
- Larkspur runs on the panel host.

## Unfiled

- Paul's second address is paul@example.org.
- Heads Up Mailer retries three times.
- Build finished at 14:02 today.
`;

  beforeEach(async () => {
    db = await createTestDb();
    dir = mkdtempSync(join(tmpdir(), "core-hk-"));
    corePath = join(dir, "core.md");
    longTermDir = join(dir, "long-term");
    mkdirSync(longTermDir);
    writeFileSync(corePath, CORE, "utf-8");
  });

  afterEach(async () => {
    clearProviders();
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  function deps(): CoreHousekeepingDeps {
    return {
      db,
      aliases: ALIASES,
      strategyName: STRATEGY,
      coreMemoryPath: corePath,
      longTermDir,
    };
  }

  const ROUTES = `<<<ROUTES>>>[
    {"bullet":1,"section":"Email"},
    {"bullet":2,"demote":"Heads Up Mailer"},
    {"bullet":3,"drop":"transient build status"}
  ]<<<END>>>`;
  const EMAIL_MERGED = `<<<SECTION>>>
- Zee's address is zee@example.org.
- Paul's second address is paul@example.org.
<<<END>>>`;

  it("does nothing, and calls no model, when nothing is unfiled and core is under budget", async () => {
    const tidy = CORE.slice(0, CORE.indexOf("## Unfiled")).trimEnd() + "\n";
    writeFileSync(corePath, tidy, "utf-8");
    // No provider registered: a model call would throw.
    const outcome = await tidyCore(deps(), config());
    expect(outcome.status).toBe("unchanged");
    expect(readFileSync(corePath, "utf-8")).toBe(tidy);
  });

  it("files, demotes and drops unfiled facts, and hands demotions to the decant", async () => {
    const stub = new StubProvider({ route: { text: ROUTES }, merge: { text: EMAIL_MERGED } });
    registerProvider(stub);

    const outcome = await tidyCore(deps(), config());
    expect(outcome.status).toBe("tidied");
    expect(outcome).toMatchObject({ filed: 1, demoted: 1, dropped: 1, unfiledLeft: 0 });
    expect(outcome.sectionsMerged).toEqual(["Email"]);

    const core = readFileSync(corePath, "utf-8");
    expect(core).toContain("## Email <!-- keep -->");
    expect(core).toContain("paul@example.org");
    expect(core).not.toContain("## Unfiled");
    expect(core).not.toContain("14:02");

    const files = readdirSync(longTermDir);
    expect(files).toHaveLength(1);
    expect(files[0].endsWith(CORE_DEMOTION_FILE_SUFFIX)).toBe(true);
    expect(outcome.demotionFile).toBe(files[0]);
    expect(readFileSync(join(longTermDir, files[0]), "utf-8")).toBe(
      "### Heads Up Mailer\n- Heads Up Mailer retries three times.\n",
    );
  });

  it("asks for minimal thinking on merges only, leaving judgement calls to think", async () => {
    const stub = new StubProvider({ route: { text: ROUTES }, merge: { text: EMAIL_MERGED } });
    registerProvider(stub);
    await tidyCore(deps(), config());
    expect(stub.requests.map((r) => r.step)).toEqual(["route", "merge"]);
    expect(stub.requests.map((r) => r.req.thinking)).toEqual([undefined, "minimal"]);
  });

  it("creates a new section for facts routed to one", async () => {
    registerProvider(
      new StubProvider({
        route: {
          text: `[{"bullet":1,"new_section":"People"},{"bullet":2,"new_section":"People"},{"bullet":3,"drop":"x"}]`,
        },
      }),
    );
    const outcome = await tidyCore(deps(), config());
    expect(outcome.sectionsCreated).toEqual(["People"]);
    const doc = parseCore(readFileSync(corePath, "utf-8"));
    expect(doc.sections.map((s) => s.heading)).toEqual(["Email", "Projects", "People"]);
    expect(doc.unfiled).toEqual([]);
  });

  it("keeps facts unfiled when their merge drops an email", async () => {
    registerProvider(
      new StubProvider({
        route: { text: ROUTES },
        merge: { text: "<<<SECTION>>>\n- Zee's address is zee@example.org.\n<<<END>>>" },
      }),
    );
    const outcome = await tidyCore(deps(), config());
    expect(outcome.status).toBe("partial");
    expect(outcome.unfiledLeft).toBe(1);
    const doc = parseCore(readFileSync(corePath, "utf-8"));
    expect(doc.unfiled).toEqual(["- Paul's second address is paul@example.org."]);
  });

  it("keeps every fact unfiled when the routing reply is cut off", async () => {
    registerProvider(new StubProvider({ route: { text: ROUTES, stopReason: "max_tokens" } }));
    const outcome = await tidyCore(deps(), config());
    expect(outcome.status).toBe("partial");
    expect(outcome.unfiledLeft).toBe(3);
    expect(readFileSync(corePath, "utf-8")).toBe(CORE);
    expect(readdirSync(longTermDir)).toEqual([]);
  });

  it("moves chosen sections to long-term when over budget, never a keep section", async () => {
    const tidy = CORE.slice(0, CORE.indexOf("## Unfiled")).trimEnd() + "\n";
    writeFileSync(corePath, tidy, "utf-8");
    const stub = new StubProvider({ demote: { text: `<<<DEMOTE>>>{"demote":[1]}<<<END>>>` } });
    registerProvider(stub);

    const outcome = await tidyCore(deps(), config(10));
    expect(outcome.sectionsDemoted).toEqual(["Projects"]);
    expect(outcome.demoted).toBe(2);
    // Only Projects was offered: Email is keep-marked.
    const offered = String(stub.requests[0].req.system?.[0]?.text ?? "");
    expect(offered).toContain("BLOCK 1: Projects");
    expect(offered).not.toContain("BLOCK 2");

    const doc = parseCore(readFileSync(corePath, "utf-8"));
    expect(doc.sections.map((s) => s.heading)).toEqual(["Email"]);
    const [file] = readdirSync(longTermDir);
    expect(readFileSync(join(longTermDir, file), "utf-8")).toContain(
      "### Projects\n- Heads Up Mailer queues through Redis.",
    );
  });

  it("leaves demotion until every unfiled fact is filed", async () => {
    registerProvider(
      new StubProvider({
        route: { text: `[{"bullet":1,"section":"Email"},{"bullet":2,"demote":"Heads Up Mailer"}]` },
        merge: { text: EMAIL_MERGED },
        demote: new Error("demotion should not run"),
      }),
    );
    const outcome = await tidyCore(deps(), { ...config(10), unfiledBatchSize: 2 });
    expect(outcome.unfiledLeft).toBe(1);
    expect(outcome.sectionsDemoted).toEqual([]);
    expect(outcome.status).toBe("tidied");
  });

  it("refiles a named section into Unfiled before routing", async () => {
    registerProvider(
      new StubProvider({
        route: {
          text: `[${[1, 2, 3, 4, 5].map((n) => `{"bullet":${n},"new_section":"Sorted"}`).join(",")}]`,
        },
      }),
    );
    const outcome = await tidyCore(deps(), config(), { refileSection: "Projects" });
    expect(outcome.filed).toBe(5);
    const doc = parseCore(readFileSync(corePath, "utf-8"));
    expect(doc.sections.map((s) => s.heading)).toEqual(["Email", "Sorted"]);
  });

  it("reports an error, and writes nothing, when the refile names a keep section", async () => {
    const outcome = await tidyCore(deps(), config(), { refileSection: "Email" });
    expect(outcome.status).toBe("error");
    expect(outcome.detail).toMatch(/keep/);
    expect(readFileSync(corePath, "utf-8")).toBe(CORE);
  });

  it("records the run without touching the dream's _global state row", async () => {
    await db("memory_strategy_state").insert({
      id: "dream-row",
      strategy_name: STRATEGY,
      scope_kind: "global",
      scope_id: "_global",
      state: JSON.stringify({ last_dream_at: "2026-06-20T02:00:00Z" }),
      updated_at: "2026-06-20T02:00:00Z",
    });
    registerProvider(new StubProvider({ route: { text: ROUTES }, merge: { text: EMAIL_MERGED } }));
    await tidyCore(deps(), config());
    const rows = await db("memory_strategy_state").where({ strategy_name: STRATEGY });
    expect(rows).toHaveLength(2);
    const dream = rows.find((r: { scope_id: string }) => r.scope_id === "_global");
    expect(JSON.parse(dream.state as string)).toEqual({ last_dream_at: "2026-06-20T02:00:00Z" });
  });
});
