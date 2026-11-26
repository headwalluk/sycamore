import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { createTestDb } from "./helpers/db.js";
import {
  clearProviders,
  ModelProvider,
  registerProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { AliasMap } from "../src/providers/aliases.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { createVault } from "../src/vault/index.js";
import { MEMORY_CHANGES_DEFAULTS } from "../src/constants.js";
import {
  applyEdits,
  numberLines,
  parseChangeLine,
  parseChangesSection,
  parseEditReply,
  runChangeSweep,
  validateEdits,
  type ChangeSweepDeps,
} from "../src/memory/change-sweep.js";
import {
  listMemoryChanges,
  listPendingMemoryChanges,
  normaliseTerms,
  recordMemoryChangeFailure,
  recordMemoryChanges,
} from "../src/memory/changes-store.js";
import { parseDreamResponse, runDream } from "../src/memory/dream-executor.js";

// ── Stub provider ────────────────────────────────────────────────

/**
 * Replies by which prompt is asking: the dream, or the change fix for a
 * named file. The fix prompt names its file in the system prompt
 * (`## The file: <label>`).
 */
class StubProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  readonly fixFiles: string[] = [];
  readonly systemPrompts: string[] = [];
  constructor(
    private readonly fixReplies: Record<string, string | Error>,
    private readonly dreamReply = "",
    private readonly dreamStopReason: "end_turn" | "max_tokens" = "end_turn",
  ) {
    super();
  }
  async send(req: CanonicalRequest): Promise<CanonicalResponse> {
    const system = req.system?.map((block) => block.text).join("\n") ?? "";
    this.systemPrompts.push(system);
    let text: string;
    let stopReason: "end_turn" | "max_tokens" = "end_turn";
    const fileMatch = system.match(/## The file: (\S+)/);
    if (fileMatch) {
      const label = fileMatch[1] ?? "";
      this.fixFiles.push(label);
      const reply = this.fixReplies[label];
      if (reply === undefined) throw new Error(`stub has no fix reply for ${label}`);
      if (reply instanceof Error) throw reply;
      text = reply;
    } else {
      text = this.dreamReply;
      stopReason = this.dreamStopReason;
    }
    return {
      provider: "anthropic",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text }],
      stopReason,
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

function edits(list: unknown[]): string {
  return `<<<EDITS>>>\n${JSON.stringify(list)}\n<<<END>>>`;
}

const ALIASES: AliasMap = { fast: "anthropic/claude-haiku-4-5" };
const STRATEGY = "standard-2026-04";

const WHATSAPP = {
  changedOn: "2026-10-11",
  summary: "WhatsApp support was removed from Sycamore",
  terms: ["WhatsApp", "whatsapp_send"],
};

// ── Parsing ──────────────────────────────────────────────────────

describe("parseChangeLine", () => {
  it("parses a date, a summary and comma-separated terms", () => {
    expect(
      parseChangeLine("- 2026-10-11 | WhatsApp was removed | WhatsApp, whatsapp_send, Baileys"),
    ).toEqual({
      changedOn: "2026-10-11",
      summary: "WhatsApp was removed",
      terms: ["WhatsApp", "whatsapp_send", "Baileys"],
    });
  });

  it("rejects a line without three parts, a bad date, an empty summary or no terms", () => {
    expect(parseChangeLine("- 2026-10-11 | WhatsApp was removed")).toBeNull();
    expect(parseChangeLine("- 11 Oct | WhatsApp was removed | WhatsApp")).toBeNull();
    expect(parseChangeLine("- 2026-10-11 |  | WhatsApp")).toBeNull();
    expect(parseChangeLine("- 2026-10-11 | WhatsApp was removed | , ")).toBeNull();
  });
});

describe("parseChangesSection", () => {
  it("reads only the bullets under ## Changes and drops malformed ones", () => {
    const reply = `## Long-term updates

- not a change

## Changes
- 2026-10-11 | WhatsApp was removed | WhatsApp
- not a change line
- 2026-06-27 | Cron jobs were replaced by programs | cron_create, cron-jobs

## Something else
- 2026-01-01 | ignored | ignored`;
    expect(parseChangesSection(reply).map((change) => change.summary)).toEqual([
      "WhatsApp was removed",
      "Cron jobs were replaced by programs",
    ]);
  });

  it("returns nothing when there's no ## Changes section", () => {
    expect(parseChangesSection("## Changes\n\n")).toEqual([]);
    expect(parseChangesSection("## Long-term updates\n- a fact")).toEqual([]);
  });
});

describe("parseDreamResponse", () => {
  it("keeps ## Changes lines out of the core and long-term sections", () => {
    const parsed = parseDreamResponse(`## Long-term updates

### Sycamore
- Email is the operator channel.

## Core updates
- Email is the primary alert channel.

## Changes
- 2026-10-11 | WhatsApp was removed | WhatsApp, Baileys`);
    expect(parsed.coreUpdates).toEqual(["- Email is the primary alert channel."]);
    expect(parsed.longTerm).not.toContain("WhatsApp");
    expect(parsed.changes).toEqual([
      { changedOn: "2026-10-11", summary: "WhatsApp was removed", terms: ["WhatsApp", "Baileys"] },
    ]);
  });
});

describe("normaliseTerms", () => {
  it("trims, strips quotes, drops short terms and duplicates, and caps the list", () => {
    expect(normaliseTerms([" `WhatsApp` ", "whatsapp", "wa", '"Baileys"'])).toEqual([
      "WhatsApp",
      "Baileys",
    ]);
    const many = Array.from({ length: 20 }, (unusedValue, index) => `term-${index}`);
    expect(normaliseTerms(many)).toHaveLength(MEMORY_CHANGES_DEFAULTS.MAX_TERMS);
  });
});

// ── Edit lists ───────────────────────────────────────────────────

const TOPIC = `---
title: Sycamore capabilities
summary: Tools, WhatsApp image sending and helpers
updated: 2026-10-01
---

# Sycamore capabilities

- The \`whatsapp_send\` tool needs images on the allowlist.
- Email is the operator channel.
- Helpers live in ~/helpers.
`;

describe("numberLines", () => {
  it("numbers every line from 1, without the trailing newline's empty line", () => {
    const numbered = numberLines("a\nb\n");
    expect(numbered).toBe("1| a\n2| b");
  });
});

describe("parseEditReply", () => {
  it("pulls the JSON array from between the markers", () => {
    expect(parseEditReply(edits([{ line: 1, action: "delete" }]))).toEqual([
      { line: 1, action: "delete" },
    ]);
  });

  it("throws when the block is missing or isn't an array", () => {
    expect(() => parseEditReply("no edits here")).toThrow(/no <<<EDITS>>>/);
    expect(() => parseEditReply('<<<EDITS>>>{"line":1}<<<END>>>')).toThrow(/isn't a JSON array/);
  });
});

describe("validateEdits", () => {
  it("accepts a replace and a delete on body lines, sorted by line", () => {
    const result = validateEdits(TOPIC, [
      { line: 10, action: "delete" },
      { line: 3, action: "replace", text: "summary: Tools and helpers" },
    ]);
    expect(result).toEqual({
      edits: [
        { line: 3, action: "replace", text: "summary: Tools and helpers" },
        { line: 10, action: "delete" },
      ],
      dropped: [],
    });
  });

  it("refuses a line out of range or edited twice, and an unknown action", () => {
    expect(() => validateEdits(TOPIC, [{ line: 0, action: "delete" }])).toThrow(/out of range/);
    expect(() => validateEdits(TOPIC, [{ line: 99, action: "delete" }])).toThrow(/out of range/);
    expect(() =>
      validateEdits(TOPIC, [
        { line: 9, action: "delete" },
        { line: 9, action: "replace", text: "x" },
      ]),
    ).toThrow(/edited twice/);
    expect(() => validateEdits(TOPIC, [{ line: 9, action: "rewrite" }])).toThrow(/unknown action/);
  });

  it("drops edits to frontmatter other than the summary, and keeps the rest", () => {
    const result = validateEdits(TOPIC, [
      { line: 1, action: "delete" },
      { line: 2, action: "replace", text: "title: x" },
      { line: 9, action: "delete" },
    ]);
    expect(result.edits).toEqual([{ line: 9, action: "delete" }]);
    expect(result.dropped).toEqual([
      { line: 1, reason: "frontmatter can't be edited" },
      { line: 2, reason: "frontmatter can't be edited" },
    ]);
  });

  it("keeps the summary a summary line and never deletes it", () => {
    expect(validateEdits(TOPIC, [{ line: 3, action: "delete" }]).dropped).toEqual([
      { line: 3, reason: "the summary can't be deleted" },
    ]);
    expect(validateEdits(TOPIC, [{ line: 3, action: "replace", text: "Tools" }]).dropped).toEqual([
      { line: 3, reason: "the summary must stay a summary line" },
    ]);
  });

  it("renames a heading at the same level but never deletes or demotes one", () => {
    const renamed = validateEdits(TOPIC, [
      { line: 7, action: "replace", text: "# Sycamore capabilities (current)" },
    ]);
    expect(renamed.edits).toHaveLength(1);
    expect(validateEdits(TOPIC, [{ line: 7, action: "delete" }]).dropped).toEqual([
      { line: 7, reason: "a heading can't be deleted" },
    ]);
    expect(
      validateEdits(TOPIC, [{ line: 7, action: "replace", text: "## Sycamore capabilities" }])
        .dropped,
    ).toEqual([{ line: 7, reason: "a heading must stay a heading at the same level" }]);
  });

  it("keeps a heading's keep marker", () => {
    const core = "# Core\n\n## WhatsApp <!-- keep -->\n\n- a\n- b\n- c\n";
    expect(
      validateEdits(core, [{ line: 3, action: "replace", text: "## Messaging" }]).dropped,
    ).toEqual([{ line: 3, reason: "a heading must keep its <!-- keep --> marker" }]);
    expect(
      validateEdits(core, [{ line: 3, action: "replace", text: "## Messaging <!-- keep -->" }])
        .edits,
    ).toHaveLength(1);
  });

  it("refuses an empty or multi-line replacement", () => {
    expect(() => validateEdits(TOPIC, [{ line: 9, action: "replace", text: "  " }])).toThrow(
      /one non-empty line/,
    );
    expect(() => validateEdits(TOPIC, [{ line: 9, action: "replace", text: "a\nb" }])).toThrow(
      /one non-empty line/,
    );
  });

  it("refuses edits to more than half the file's non-blank lines", () => {
    const content = "- a\n- b\n- c\n- d\n";
    expect(() =>
      validateEdits(content, [
        { line: 1, action: "delete" },
        { line: 2, action: "delete" },
        { line: 3, action: "delete" },
      ]),
    ).toThrow(/more than half/);
  });
});

describe("applyEdits", () => {
  it("replaces and deletes only the named lines and keeps the trailing newline", () => {
    const result = applyEdits(TOPIC, [
      { line: 3, action: "replace", text: "summary: Tools and helpers" },
      { line: 9, action: "delete" },
    ]);
    expect(result).toBe(
      TOPIC.replace(
        "summary: Tools, WhatsApp image sending and helpers",
        "summary: Tools and helpers",
      ).replace("- The `whatsapp_send` tool needs images on the allowlist.\n", ""),
    );
  });
});

// ── The store ────────────────────────────────────────────────────

describe("memory changes store", () => {
  let db: Knex;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await db.destroy();
  });

  it("records an event once, ignoring case in the summary", async () => {
    const first = await recordMemoryChanges(db, [WHATSAPP], "dream");
    const again = await recordMemoryChanges(
      db,
      [{ ...WHATSAPP, summary: WHATSAPP.summary.toUpperCase() }],
      "scan",
    );
    expect(first).toHaveLength(1);
    expect(again).toHaveLength(0);
    expect(await listPendingMemoryChanges(db)).toHaveLength(1);
  });

  it("skips an event with no usable terms", async () => {
    const recorded = await recordMemoryChanges(db, [{ ...WHATSAPP, terms: ["wa"] }], "dream");
    expect(recorded).toEqual([]);
  });

  it("keeps a failing event pending until the attempt cap, then marks it failed", async () => {
    const [change] = await recordMemoryChanges(db, [WHATSAPP], "dream");
    if (!change) throw new Error("not recorded");
    let current = change;
    const statuses: string[] = [];
    for (let attempt = 0; attempt < MEMORY_CHANGES_DEFAULTS.MAX_ATTEMPTS; attempt++) {
      statuses.push(await recordMemoryChangeFailure(db, current, { reason: "boom" }));
      current = { ...current, attempts: current.attempts + 1 };
    }
    expect(statuses).toEqual(["pending", "pending", "failed"]);
    const [row] = await listMemoryChanges(db, 1);
    expect(row?.attempts).toBe(MEMORY_CHANGES_DEFAULTS.MAX_ATTEMPTS);
    expect(row?.result?.reason).toBe("boom");
  });
});

// ── The sweep ────────────────────────────────────────────────────

const CORE = `# Core memory

## Tool reliability <!-- keep -->

- The \`whatsapp_send\` tool requires image paths to be on the allowlist.
- Always check exit codes from shell_exec.

## Email <!-- keep -->

- WhatsApp support has been removed; email is the primary channel.
`;

const BIO = `# Paul Faulkner

- Checks the WhatsApp connection before leaving for the day.
- Prefers British English.
`;

const SOUL = `# Soul

- On WhatsApp, keep it short.
`;

describe("runChangeSweep", () => {
  let db: Knex;
  let root: string;
  let memoryDir: string;
  let addressBookDir: string;

  beforeEach(async () => {
    db = await createTestDb();
    root = mkdtempSync(join(tmpdir(), "sycamore-changes-"));
    memoryDir = join(root, "memory");
    addressBookDir = join(root, "address-book");
    mkdirSync(join(memoryDir, "long-term"), { recursive: true });
    mkdirSync(addressBookDir, { recursive: true });
    writeFileSync(join(memoryDir, "core.md"), CORE);
    writeFileSync(join(memoryDir, "long-term", "sycamore-capabilities.md"), TOPIC);
    writeFileSync(join(memoryDir, "long-term", "unrelated.md"), "# Unrelated\n\n- Nothing here.\n");
    writeFileSync(join(addressBookDir, "paul-faulkner.md"), BIO);
    writeFileSync(join(root, "SOUL.md"), SOUL);
  });

  afterEach(async () => {
    clearProviders();
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  function deps(): ChangeSweepDeps {
    return {
      db,
      aliases: ALIASES,
      strategyName: STRATEGY,
      memoryDir,
      addressBookDir,
      operatorFiles: [join(root, "SOUL.md")],
      vault: createVault(root),
      prunePolicy: { retentionDays: 90, minKeep: 10 },
    };
  }

  const sweepConfig = { modelAlias: "fast", temperature: 0.2, dryRun: false };

  const GOOD_REPLIES = {
    "core.md": edits([{ line: 5, action: "delete" }]),
    "long-term/sycamore-capabilities.md": edits([
      { line: 3, action: "replace", text: "summary: Tools and helpers" },
      { line: 9, action: "delete" },
    ]),
    "address-book/paul-faulkner.md": edits([
      {
        line: 3,
        action: "replace",
        text: "- Used to check the WhatsApp connection before leaving (WhatsApp was removed on 2026-10-11).",
      },
    ]),
  };

  it("corrects every file that mentions the change and marks it applied", async () => {
    const stub = new StubProvider(GOOD_REPLIES);
    registerProvider(stub);
    await recordMemoryChanges(db, [WHATSAPP], "dream");

    const result = await runChangeSweep(deps(), sweepConfig);

    expect(stub.fixFiles.sort()).toEqual(Object.keys(GOOD_REPLIES).sort());
    expect(result.applied).toBe(1);
    const core = readFileSync(join(memoryDir, "core.md"), "utf-8");
    expect(core).not.toContain("whatsapp_send");
    expect(core).toContain("- Always check exit codes from shell_exec.");
    expect(core).toContain("## Tool reliability <!-- keep -->");
    expect(readFileSync(join(addressBookDir, "paul-faulkner.md"), "utf-8")).toContain(
      "Used to check the WhatsApp connection",
    );
    const [row] = await listMemoryChanges(db, 1);
    expect(row?.status).toBe("applied");
    expect(row?.result?.edited?.sort()).toEqual(Object.keys(GOOD_REPLIES).sort());
  });

  it("flags SOUL.md but never edits it or sends it to the model", async () => {
    registerProvider(new StubProvider(GOOD_REPLIES));
    await recordMemoryChanges(db, [WHATSAPP], "dream");

    const result = await runChangeSweep(deps(), sweepConfig);

    expect(readFileSync(join(root, "SOUL.md"), "utf-8")).toBe(SOUL);
    expect([...result.flagged.values()]).toEqual([["SOUL.md"]]);
    const [row] = await listMemoryChanges(db, 1);
    expect(row?.result?.flagged).toEqual(["SOUL.md"]);
  });

  it("snapshots each corrected file to the vault first", async () => {
    registerProvider(new StubProvider(GOOD_REPLIES));
    await recordMemoryChanges(db, [WHATSAPP], "dream");

    await runChangeSweep(deps(), sweepConfig);

    const versions = readdirSync(join(root, "vault", "memory", "core.md"));
    expect(versions).toHaveLength(1);
    const snapshot = readFileSync(
      join(root, "vault", "memory", "core.md", versions[0] ?? ""),
      "utf-8",
    );
    expect(snapshot).toBe(CORE);
  });

  it("writes nothing and leaves the event pending on a dry run", async () => {
    registerProvider(new StubProvider(GOOD_REPLIES));
    await recordMemoryChanges(db, [WHATSAPP], "dream");

    const result = await runChangeSweep(deps(), { ...sweepConfig, dryRun: true });

    expect(result.files.find((file) => file.label === "core.md")?.edits).toEqual([
      {
        line: 5,
        action: "delete",
        before: "- The `whatsapp_send` tool requires image paths to be on the allowlist.",
      },
    ]);
    expect(readFileSync(join(memoryDir, "core.md"), "utf-8")).toBe(CORE);
    expect((await listPendingMemoryChanges(db)).map((change) => change.status)).toEqual([
      "pending",
    ]);
  });

  it("leaves a file alone and retries the event when its edit list is malformed", async () => {
    registerProvider(
      new StubProvider({ ...GOOD_REPLIES, "core.md": edits([{ line: 999, action: "delete" }]) }),
    );
    await recordMemoryChanges(db, [WHATSAPP], "dream");

    const result = await runChangeSweep(deps(), sweepConfig);

    expect(result.files.find((file) => file.label === "core.md")?.error).toMatch(/out of range/);
    expect(readFileSync(join(memoryDir, "core.md"), "utf-8")).toBe(CORE);
    const [pending] = await listPendingMemoryChanges(db);
    expect(pending?.attempts).toBe(1);
    expect(pending?.result?.reason).toMatch(/core\.md: line 999 is out of range/);
  });

  it("keeps the files an earlier attempt edited in the event's record", async () => {
    registerProvider(
      new StubProvider({ ...GOOD_REPLIES, "core.md": new Error("provider timed out") }),
    );
    await recordMemoryChanges(db, [WHATSAPP], "dream");
    await runChangeSweep(deps(), sweepConfig);

    clearProviders();
    registerProvider(
      new StubProvider({
        "core.md": edits([{ line: 5, action: "delete" }]),
        "long-term/sycamore-capabilities.md": edits([]),
        "address-book/paul-faulkner.md": edits([]),
      }),
    );
    await runChangeSweep(deps(), sweepConfig);

    const [row] = await listMemoryChanges(db, 1);
    expect(row?.status).toBe("applied");
    expect(row?.result?.edited?.sort()).toEqual(Object.keys(GOOD_REPLIES).sort());
  });

  it("drops an edit to a heading and still applies the file's other edits", async () => {
    registerProvider(
      new StubProvider({
        ...GOOD_REPLIES,
        "core.md": edits([
          { line: 3, action: "delete" },
          { line: 5, action: "delete" },
        ]),
      }),
    );
    await recordMemoryChanges(db, [WHATSAPP], "dream");

    const result = await runChangeSweep(deps(), sweepConfig);

    const core = readFileSync(join(memoryDir, "core.md"), "utf-8");
    expect(core).toContain("## Tool reliability <!-- keep -->");
    expect(core).not.toContain("whatsapp_send");
    expect(result.applied).toBe(1);
  });

  it("carries on with the other files when one call fails", async () => {
    registerProvider(
      new StubProvider({ ...GOOD_REPLIES, "core.md": new Error("provider timed out") }),
    );
    await recordMemoryChanges(db, [WHATSAPP], "dream");

    await runChangeSweep(deps(), sweepConfig);

    expect(readFileSync(join(addressBookDir, "paul-faulkner.md"), "utf-8")).toContain(
      "Used to check",
    );
    expect((await listPendingMemoryChanges(db))[0]?.attempts).toBe(1);
  });

  it("skips an event whose terms match too many files", async () => {
    for (let index = 0; index <= MEMORY_CHANGES_DEFAULTS.MAX_FILES_PER_EVENT; index++) {
      writeFileSync(join(memoryDir, "long-term", `note-${index}.md`), "- Sycamore runs here.\n");
    }
    const stub = new StubProvider({});
    registerProvider(stub);
    await recordMemoryChanges(
      db,
      [{ changedOn: "2026-10-11", summary: "Something changed", terms: ["Sycamore"] }],
      "dream",
    );

    const result = await runChangeSweep(deps(), sweepConfig);

    expect(result.tooBroad).toHaveLength(1);
    expect(stub.fixFiles).toEqual([]);
    const [row] = await listMemoryChanges(db, 1);
    expect(row?.status).toBe("skipped");
  });

  it("does nothing when there are no pending events", async () => {
    const stub = new StubProvider({});
    registerProvider(stub);
    const result = await runChangeSweep(deps(), sweepConfig);
    expect(result.changes).toEqual([]);
    expect(stub.fixFiles).toEqual([]);
  });
});

// ── The dream ────────────────────────────────────────────────────

describe("runDream with change events", () => {
  let db: Knex;
  let root: string;

  beforeEach(async () => {
    db = await createTestDb();
    root = mkdtempSync(join(tmpdir(), "sycamore-dream-changes-"));
    mkdirSync(join(root, "memory", "short-term"), { recursive: true });
    mkdirSync(join(root, "memory", "long-term"), { recursive: true });
    mkdirSync(join(root, "address-book"), { recursive: true });
    writeFileSync(join(root, "memory", "core.md"), CORE);
    writeFileSync(
      join(root, "memory", "short-term", "2026-10-11.md"),
      "Paul removed WhatsApp from Sycamore today. Email is the operator channel now.\n",
    );
  });

  afterEach(async () => {
    clearProviders();
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  it("records the change, corrects older memory and leaves tonight's daily alone", async () => {
    const dreamReply = `## Long-term updates

### Sycamore
- WhatsApp was removed on 2026-10-11; email is the operator channel.

## Changes
- 2026-10-11 | WhatsApp support was removed from Sycamore | WhatsApp, whatsapp_send`;
    const stub = new StubProvider(
      { "core.md": edits([{ line: 5, action: "delete" }]) },
      dreamReply,
    );
    registerProvider(stub);

    const result = await runDream(
      {
        db,
        aliases: ALIASES,
        strategyName: STRATEGY,
        shortTermDir: join(root, "memory", "short-term"),
        longTermDir: join(root, "memory", "long-term"),
        coreMemoryPath: join(root, "memory", "core.md"),
        addressBookDir: join(root, "address-book"),
        operatorFiles: [],
        vault: createVault(root),
        prunePolicy: { retentionDays: 90, minKeep: 10 },
      },
      { modelAlias: "fast", temperature: 0.2, maxTokens: 4096 },
    );

    expect(result.changesRecorded).toBe(1);
    expect(result.changesApplied).toBe(1);
    expect(stub.fixFiles).toEqual(["core.md"]);
    expect(readFileSync(join(root, "memory", "core.md"), "utf-8")).not.toContain("whatsapp_send");
    const [row] = await listMemoryChanges(db, 1);
    expect(row?.source).toBe("dream");
    expect(row?.status).toBe("applied");
  });

  function dreamDeps(): Parameters<typeof runDream>[0] {
    return {
      db,
      aliases: ALIASES,
      strategyName: STRATEGY,
      shortTermDir: join(root, "memory", "short-term"),
      longTermDir: join(root, "memory", "long-term"),
      coreMemoryPath: join(root, "memory", "core.md"),
      addressBookDir: join(root, "address-book"),
      operatorFiles: [],
      vault: createVault(root),
      prunePolicy: { retentionDays: 90, minKeep: 10 },
    };
  }
  const shortTermFile = (): string => join(root, "memory", "short-term", "2026-10-11.md");

  it("keeps short-term and writes nothing when the dream reply was cut off at max_tokens", async () => {
    const cutOffReply =
      "## Long-term updates\n\n### Sycamore\n- WhatsApp was removed on 2026-10-11";
    registerProvider(new StubProvider({}, cutOffReply, "max_tokens"));

    const result = await runDream(dreamDeps(), {
      modelAlias: "fast",
      temperature: 0.2,
      maxTokens: 4096,
    });

    expect(result.dreamed).toBe(false);
    expect(existsSync(shortTermFile())).toBe(true);
    expect(readdirSync(join(root, "memory", "long-term"))).toEqual([]);
  });

  function longTermText(): string {
    const dir = join(root, "memory", "long-term");
    return readdirSync(dir)
      .map((file) => readFileSync(join(dir, file), "utf-8"))
      .join("\n");
  }

  it("keeps a bio update for an unknown contact in long-term, then clears short-term", async () => {
    registerProvider(new StubProvider({}, "## Bio updates\n\n### Robin Ashby\n- Likes tea."));

    const result = await runDream(dreamDeps(), {
      modelAlias: "fast",
      temperature: 0.2,
      maxTokens: 4096,
    });

    expect(result.bioUpdates).toEqual([]);
    expect(result.bioUpdatesNotFiled).toEqual(["Robin Ashby"]);
    const longTerm = longTermText();
    expect(longTerm).toContain("## Bio updates not filed");
    expect(longTerm).toMatch(
      /### Robin Ashby\n\nNot filed: no bio file at robin-ashby\.md\.\n\n- Likes tea\./,
    );
    expect(existsSync(shortTermFile())).toBe(false);
  });

  it("keeps the unfiled bio update alongside the run's other long-term output", async () => {
    registerProvider(
      new StubProvider(
        {},
        "## Long-term updates\n\n### Sycamore\n- Email is the operator channel.\n\n" +
          "## Bio updates\n\n### Robin Ashby\n- Likes tea.",
      ),
    );

    const result = await runDream(dreamDeps(), {
      modelAlias: "fast",
      temperature: 0.2,
      maxTokens: 4096,
    });

    expect(result.longTermUpdated).toBe(true);
    expect(readdirSync(join(root, "memory", "long-term"))).toHaveLength(1);
    const longTerm = longTermText();
    expect(longTerm).toContain("- Email is the operator channel.");
    expect(longTerm).toContain("- Likes tea.");
    expect(existsSync(shortTermFile())).toBe(false);
  });

  it("writes nothing and keeps short-term when change events can't be recorded", async () => {
    // Reads still work (the dream lists recent changes first); only the insert fails.
    await db.raw(
      "CREATE TRIGGER refuse_change_insert BEFORE INSERT ON memory_changes " +
        "BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END",
    );
    registerProvider(
      new StubProvider(
        {},
        "## Long-term updates\n\n### Sycamore\n- WhatsApp was removed.\n\n" +
          "## Core updates\n- Email is the operator channel.\n\n" +
          "## Changes\n- 2026-10-11 | WhatsApp support was removed | WhatsApp, whatsapp_send",
      ),
    );

    const result = await runDream(dreamDeps(), {
      modelAlias: "fast",
      temperature: 0.2,
      maxTokens: 4096,
    });

    expect(result.dreamed).toBe(false);
    expect(existsSync(shortTermFile())).toBe(true);
    expect(readdirSync(join(root, "memory", "long-term"))).toEqual([]);
    expect(readFileSync(join(root, "memory", "core.md"), "utf-8")).toBe(CORE);
  });

  it("clears short-term once something was written", async () => {
    registerProvider(
      new StubProvider(
        {},
        "## Long-term updates\n\n### Sycamore\n- Email is the operator channel.",
      ),
    );

    await runDream(dreamDeps(), { modelAlias: "fast", temperature: 0.2, maxTokens: 4096 });

    expect(existsSync(shortTermFile())).toBe(false);
  });

  it("files a bio update headed with a first name in the contact's bio", async () => {
    const now = new Date().toISOString();
    await db("contacts").insert({
      id: "contact-paul",
      display_name: "Paul Faulkner",
      slug: "paul-faulkner",
      bio_path: "paul-faulkner.md",
      created_at: now,
      updated_at: now,
      metadata: "{}",
    });
    writeFileSync(join(root, "address-book", "paul-faulkner.md"), "# Paul Faulkner\n");
    registerProvider(
      new StubProvider({}, "## Bio updates\n\n### Paul\n- Prefers British English spelling."),
    );

    const result = await runDream(
      {
        db,
        aliases: ALIASES,
        strategyName: STRATEGY,
        shortTermDir: join(root, "memory", "short-term"),
        longTermDir: join(root, "memory", "long-term"),
        coreMemoryPath: join(root, "memory", "core.md"),
        addressBookDir: join(root, "address-book"),
        operatorFiles: [],
        vault: createVault(root),
        prunePolicy: { retentionDays: 90, minKeep: 10 },
      },
      { modelAlias: "fast", temperature: 0.2, maxTokens: 4096 },
    );

    expect(result.bioUpdates).toEqual(["paul-faulkner"]);
    expect(readFileSync(join(root, "address-book", "paul-faulkner.md"), "utf-8")).toContain(
      "Prefers British English spelling.",
    );
  });

  it("snapshots core.md and the bio in the vault, at one instant, before appending", async () => {
    const now = new Date().toISOString();
    await db("contacts").insert({
      id: "contact-paul",
      display_name: "Paul Faulkner",
      slug: "paul-faulkner",
      bio_path: "paul-faulkner.md",
      created_at: now,
      updated_at: now,
      metadata: "{}",
    });
    const bioPath = join(root, "address-book", "paul-faulkner.md");
    const corePath = join(root, "memory", "core.md");
    writeFileSync(bioPath, "# Paul Faulkner\n");
    registerProvider(
      new StubProvider(
        {},
        "## Core updates\n- Paul prefers short replies.\n\n" +
          "## Bio updates\n\n### Paul\n- Prefers British English spelling.",
      ),
    );
    const vault = createVault(root);

    const result = await runDream(
      {
        db,
        aliases: ALIASES,
        strategyName: STRATEGY,
        shortTermDir: join(root, "memory", "short-term"),
        longTermDir: join(root, "memory", "long-term"),
        coreMemoryPath: corePath,
        addressBookDir: join(root, "address-book"),
        operatorFiles: [],
        vault,
        prunePolicy: { retentionDays: 90, minKeep: 10 },
      },
      { modelAlias: "fast", temperature: 0.2, maxTokens: 4096 },
    );

    expect(result.coreUpdated).toBe(true);
    expect(result.bioUpdates).toEqual(["paul-faulkner"]);
    const [coreVersion] = vault.listVersions(corePath);
    const [bioVersion] = vault.listVersions(bioPath);
    expect(readFileSync(coreVersion?.versionPath ?? "", "utf-8")).toBe(CORE);
    expect(readFileSync(bioVersion?.versionPath ?? "", "utf-8")).toBe("# Paul Faulkner\n");
    expect(bioVersion?.dateTime).toBe(coreVersion?.dateTime);

    vault.restore(bioPath, bioVersion?.dateTime ?? "");
    expect(readFileSync(bioPath, "utf-8")).toBe("# Paul Faulkner\n");
  });

  it("shows the dream the changes it already knows", async () => {
    await recordMemoryChanges(db, [WHATSAPP], "scan");
    // The pending WhatsApp event matches core.md, so the sweep needs a reply too.
    const stub = new StubProvider(
      { "core.md": edits([]) },
      "## Long-term updates\n\n### Misc\n- A durable fact.",
    );
    registerProvider(stub);

    await runDream(
      {
        db,
        aliases: ALIASES,
        strategyName: STRATEGY,
        shortTermDir: join(root, "memory", "short-term"),
        longTermDir: join(root, "memory", "long-term"),
        coreMemoryPath: join(root, "memory", "core.md"),
        addressBookDir: join(root, "address-book"),
      },
      { modelAlias: "fast", temperature: 0.2, maxTokens: 4096 },
    );

    const dreamPrompt =
      stub.systemPrompts.find((system) => system.includes('running the "dream" cycle')) ?? "";
    expect(dreamPrompt).toContain("- 2026-10-11 | WhatsApp support was removed from Sycamore");
    expect(dreamPrompt).toContain("## Change events");
  });
});
