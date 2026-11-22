import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createStandardStrategy } from "../src/memory/strategies/standard-2026-04/strategy.js";
import {
  registerStrategy,
  resolveStrategy,
  clearStrategies,
  listStrategies,
} from "../src/memory/manager.js";
import type { MemoryStrategy } from "../src/memory/types.js";

/** Create a unique temp directory for each test. */
function makeTempDir(): string {
  const dir = join(tmpdir(), `sycamore-test-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Minimal stub strategy for testing the manager. */
function stubStrategy(name: string): MemoryStrategy {
  return {
    name,
    description: `Stub strategy: ${name}`,
    async assembleContext() {
      return [];
    },
    async snapshot() {
      return { fingerprint: "stub", takenAt: Date.now() };
    },
    async consolidateConversation() {},
    async consolidateTask() {},
    async dream() {},
    async compressTurn() {
      return {};
    },
    dreamRequiresExclusiveLock() {
      return true;
    },
  };
}

// ── Strategy manager ──────────────────────────────────────────────

describe("memory strategy manager", () => {
  beforeEach(() => {
    clearStrategies();
  });

  afterEach(() => {
    clearStrategies();
  });

  it("registers and resolves a strategy by name", () => {
    const strategy = stubStrategy("test-strategy");
    registerStrategy(strategy);
    expect(resolveStrategy("test-strategy")).toBe(strategy);
  });

  it("throws on duplicate registration", () => {
    registerStrategy(stubStrategy("dupe"));
    expect(() => registerStrategy(stubStrategy("dupe"))).toThrow(
      'Duplicate memory strategy registration: "dupe"',
    );
  });

  it("throws on unknown strategy name with available list", () => {
    registerStrategy(stubStrategy("alpha"));
    registerStrategy(stubStrategy("beta"));
    expect(() => resolveStrategy("nonexistent")).toThrow(
      'Unknown memory strategy: "nonexistent". Available strategies: alpha, beta',
    );
  });

  it("throws with helpful message when no strategies registered", () => {
    expect(() => resolveStrategy("anything")).toThrow("(none registered)");
  });

  it("lists registered strategy names sorted", () => {
    registerStrategy(stubStrategy("beta"));
    registerStrategy(stubStrategy("alpha"));
    expect(listStrategies()).toEqual(["alpha", "beta"]);
  });
});

// ── standard-2026-04: assembleContext ─────────────────────────────

describe("standard-2026-04 assembleContext", () => {
  let root: string;
  let soulPath: string;
  let safetyPath: string;
  let corePath: string;
  let longTermDir: string;
  let shortTermDir: string;

  beforeEach(() => {
    root = makeTempDir();
    soulPath = join(root, "SOUL.md");
    safetyPath = join(root, "SAFETY.md");
    corePath = join(root, "memory", "core.md");
    longTermDir = join(root, "memory", "long-term");
    shortTermDir = join(root, "memory", "short-term");
    mkdirSync(longTermDir, { recursive: true });
    mkdirSync(shortTermDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function makeStrategy() {
    return createStandardStrategy({
      soul: soulPath,
      safety: safetyPath,
      core: corePath,
      longTerm: longTermDir,
      shortTerm: shortTermDir,
    });
  }

  it("returns an empty array when no memory files exist", async () => {
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toEqual([]);
  });

  it("reads SOUL.md as the first block with ephemeral cache hint", async () => {
    writeFileSync(soulPath, "# Identity\nI am a test agent.");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].tier).toBe("soul");
    expect(blocks[0].content).toContain("I am a test agent");
    expect(blocks[0].cacheHint).toBe("ephemeral");
  });

  it("reads long-term memory files sorted alphabetically", async () => {
    writeFileSync(join(longTermDir, "b-topic.md"), "# Topic B\nSecond.");
    writeFileSync(join(longTermDir, "a-topic.md"), "# Topic A\nFirst.");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].tier).toBe("long-term");
    expect(blocks[0].content).toMatch(/Topic A[\s\S]*Topic B/);
    expect(blocks[0].cacheHint).toBe("ephemeral");
  });

  it("reads short-term memory files with no cache hint", async () => {
    writeFileSync(join(shortTermDir, "2026-04-12-conv.md"), "Discussed project plans.");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].tier).toBe("short-term");
    expect(blocks[0].content).toContain("Discussed project plans");
    expect(blocks[0].cacheHint).toBe("none");
  });

  it("returns tiers in order: soul, safety, long-term, short-term", async () => {
    writeFileSync(soulPath, "# Soul\nIdentity.");
    writeFileSync(safetyPath, "# Safety\nPrinciples.");
    writeFileSync(join(longTermDir, "facts.md"), "# Facts\nLong-term.");
    writeFileSync(join(shortTermDir, "recent.md"), "# Recent\nShort-term.");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toHaveLength(4);
    expect(blocks[0].tier).toBe("soul");
    expect(blocks[1].tier).toBe("safety");
    expect(blocks[2].tier).toBe("long-term");
    expect(blocks[3].tier).toBe("short-term");
  });

  it("reads SAFETY.md between SOUL and core/long-term with ephemeral cache hint", async () => {
    writeFileSync(safetyPath, "# Safety\nPause before destructive actions.");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].tier).toBe("safety");
    expect(blocks[0].content).toContain("Pause before destructive actions");
    expect(blocks[0].cacheHint).toBe("ephemeral");
  });

  it("skips empty SAFETY.md (whitespace only)", async () => {
    writeFileSync(safetyPath, "   \n\n   ");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toEqual([]);
  });

  // ── Per-flow tier exclusion ────────────────────────────────────

  it("skips short-term memory for task_iteration flow", async () => {
    writeFileSync(soulPath, "# Soul");
    writeFileSync(join(shortTermDir, "recent.md"), "# Recent\nShort-term.");

    const strategy = makeStrategy();
    const taskBlocks = await strategy.assembleContext({ flow: "task_iteration" });
    const tiers = taskBlocks.map((b) => b.tier);
    expect(tiers).toContain("soul");
    expect(tiers).not.toContain("short-term");
  });

  it("includes short-term memory for chat flow", async () => {
    writeFileSync(soulPath, "# Soul");
    writeFileSync(join(shortTermDir, "recent.md"), "# Recent\nShort-term.");

    const strategy = makeStrategy();
    const chatBlocks = await strategy.assembleContext({ flow: "chat" });
    const tiers = chatBlocks.map((b) => b.tier);
    expect(tiers).toContain("short-term");
  });

  // ── M27.6: per-contact short-term scoping ──────────────────────

  it("reads the per-contact subdir when scope carries contactId", async () => {
    const contactA = "contact-a-0001";
    mkdirSync(join(shortTermDir, contactA), { recursive: true });
    writeFileSync(join(shortTermDir, contactA, "recent.md"), "# Recent\nPer-contact A.");

    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat", contactId: contactA });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].tier).toBe("short-term");
    expect(blocks[0].content).toContain("Per-contact A");
  });

  it("combines grandfathered top-level files with per-contact files", async () => {
    const contactA = "contact-a-0001";
    mkdirSync(join(shortTermDir, contactA), { recursive: true });
    writeFileSync(join(shortTermDir, "legacy.md"), "Grandfathered.");
    writeFileSync(join(shortTermDir, contactA, "scoped.md"), "Per-contact A.");

    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat", contactId: contactA });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].content).toContain("Grandfathered.");
    expect(blocks[0].content).toContain("Per-contact A.");
  });

  it("does not leak another contact's short-term content when scoped to a different contact", async () => {
    const contactA = "contact-a-0001";
    const contactB = "contact-b-0002";
    mkdirSync(join(shortTermDir, contactA), { recursive: true });
    mkdirSync(join(shortTermDir, contactB), { recursive: true });
    writeFileSync(join(shortTermDir, contactA, "a.md"), "Only for A.");
    writeFileSync(join(shortTermDir, contactB, "b.md"), "Only for B.");

    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat", contactId: contactA });
    const content = blocks[0]?.content ?? "";
    expect(content).toContain("Only for A.");
    expect(content).not.toContain("Only for B.");
  });

  it("reads only grandfathered top-level files when scope omits contactId", async () => {
    const contactA = "contact-a-0001";
    mkdirSync(join(shortTermDir, contactA), { recursive: true });
    writeFileSync(join(shortTermDir, "legacy.md"), "Grandfathered.");
    writeFileSync(join(shortTermDir, contactA, "scoped.md"), "Per-contact A.");

    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "handler" });
    const content = blocks[0]?.content ?? "";
    expect(content).toContain("Grandfathered.");
    expect(content).not.toContain("Per-contact A.");
  });

  // ── M50: the inner monologue's `self` bucket ────────────────────

  it("reads the self bucket for the monologue, and no contact's bucket", async () => {
    const contactA = "contact-a-0001";
    mkdirSync(join(shortTermDir, "self"), { recursive: true });
    mkdirSync(join(shortTermDir, contactA), { recursive: true });
    writeFileSync(join(shortTermDir, "self", "mono.md"), "My own reflection.");
    writeFileSync(join(shortTermDir, contactA, "a.md"), "Only for A.");

    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat", self: true });
    const content = blocks[0]?.content ?? "";
    expect(content).toContain("My own reflection.");
    expect(content).not.toContain("Only for A.");
  });

  it("never shows a chat the monologue's self bucket", async () => {
    const contactA = "contact-a-0001";
    mkdirSync(join(shortTermDir, "self"), { recursive: true });
    mkdirSync(join(shortTermDir, contactA), { recursive: true });
    writeFileSync(join(shortTermDir, "self", "mono.md"), "My own reflection.");
    writeFileSync(join(shortTermDir, contactA, "a.md"), "Only for A.");

    const strategy = makeStrategy();
    for (const scope of [{ contactId: contactA }, {}]) {
      const blocks = await strategy.assembleContext({ flow: "chat", ...scope });
      expect(blocks[0]?.content ?? "").not.toContain("My own reflection.");
    }
  });

  it("includes short-term memory for handler flow", async () => {
    writeFileSync(soulPath, "# Soul");
    writeFileSync(join(shortTermDir, "recent.md"), "# Recent\nShort-term.");

    const strategy = makeStrategy();
    const handlerBlocks = await strategy.assembleContext({ flow: "handler" });
    const tiers = handlerBlocks.map((b) => b.tier);
    expect(tiers).toContain("short-term");
  });

  it("skips empty SOUL.md (whitespace only)", async () => {
    writeFileSync(soulPath, "   \n\n   ");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toEqual([]);
  });

  it("skips tiers with no files", async () => {
    writeFileSync(soulPath, "# Soul\nHere.");
    // long-term and short-term dirs exist but are empty
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].tier).toBe("soul");
  });

  it("ignores non-.md files in memory directories", async () => {
    writeFileSync(join(longTermDir, "notes.txt"), "Not markdown.");
    writeFileSync(join(longTermDir, "real.md"), "# Real\nThis counts.");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].content).not.toContain("Not markdown");
    expect(blocks[0].content).toContain("- `real` | Real");
  });

  it("handles missing memory directories gracefully", async () => {
    rmSync(longTermDir, { recursive: true });
    rmSync(shortTermDir, { recursive: true });
    writeFileSync(soulPath, "# Soul\nStill works.");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].tier).toBe("soul");
  });

  it("indexes long-term topics instead of injecting them, and points at catalog_read", async () => {
    writeFileSync(
      join(longTermDir, "a.md"),
      "---\nsummary: About A\n---\n# Topic A\nSecret fact A",
    );
    writeFileSync(join(longTermDir, "b.md"), "# Topic B\nSecret fact B");
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    const longTerm = blocks.find((b) => b.tier === "long-term");
    expect(longTerm?.content).toContain("- `a` | Topic A: About A");
    expect(longTerm?.content).toContain("- `b` | Topic B");
    expect(longTerm?.content).toContain("catalog_read");
    expect(longTerm?.content).not.toContain("Secret fact A");
    expect(longTerm?.content).not.toContain("Secret fact B");
  });

  it("loads a pinned topic in full", async () => {
    writeFileSync(
      join(longTermDir, "hosting.md"),
      "---\npinned: true\n---\n# Hosting\nPinned fact",
    );
    const strategy = makeStrategy();
    const blocks = await strategy.assembleContext({ flow: "chat" });
    const longTerm = blocks.find((b) => b.tier === "long-term");
    expect(longTerm?.content).toContain("pinned, included below");
    expect(longTerm?.content).toContain("Pinned fact");
  });
});

// ── standard-2026-04: snapshot ────────────────────────────────────

describe("standard-2026-04 snapshot", () => {
  let root: string;

  beforeEach(() => {
    root = makeTempDir();
    mkdirSync(join(root, "memory", "long-term"), { recursive: true });
    mkdirSync(join(root, "memory", "short-term"), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function makeStrategy() {
    return createStandardStrategy({
      soul: join(root, "SOUL.md"),
      safety: join(root, "SAFETY.md"),
      core: join(root, "memory", "core.md"),
      longTerm: join(root, "memory", "long-term"),
      shortTerm: join(root, "memory", "short-term"),
    });
  }

  it("returns a fingerprint string and timestamp", async () => {
    const strategy = makeStrategy();
    const snap = await strategy.snapshot();
    expect(typeof snap.fingerprint).toBe("string");
    expect(snap.fingerprint.length).toBeGreaterThan(0);
    expect(typeof snap.takenAt).toBe("number");
  });

  it("returns the same fingerprint when files have not changed", async () => {
    writeFileSync(join(root, "SOUL.md"), "# Soul");
    const strategy = makeStrategy();
    const snap1 = await strategy.snapshot();
    const snap2 = await strategy.snapshot();
    expect(snap1.fingerprint).toBe(snap2.fingerprint);
  });

  it("returns a different fingerprint after a file is modified", async () => {
    const soulPath = join(root, "SOUL.md");
    writeFileSync(soulPath, "# Soul v1");
    const strategy = makeStrategy();
    const snap1 = await strategy.snapshot();

    // Ensure mtime changes (filesystem resolution can be coarse).
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeFileSync(soulPath, "# Soul v2");

    const snap2 = await strategy.snapshot();
    expect(snap2.fingerprint).not.toBe(snap1.fingerprint);
  });
});

// ── standard-2026-04: stubs ───────────────────────────────────────

describe("standard-2026-04 stubs", () => {
  it("consolidateConversation does not throw", async () => {
    const strategy = createStandardStrategy({
      soul: "/nonexistent",
      safety: "/nonexistent",
      core: "/nonexistent",
      longTerm: "/nonexistent",
      shortTerm: "/nonexistent",
    });
    await expect(strategy.consolidateConversation("test-id")).resolves.toBeUndefined();
  });

  it("consolidateTask does not throw", async () => {
    const strategy = createStandardStrategy({
      soul: "/nonexistent",
      safety: "/nonexistent",
      core: "/nonexistent",
      longTerm: "/nonexistent",
      shortTerm: "/nonexistent",
    });
    await expect(strategy.consolidateTask("test-id")).resolves.toBeUndefined();
  });

  it("dream does not throw", async () => {
    const strategy = createStandardStrategy({
      soul: "/nonexistent",
      safety: "/nonexistent",
      core: "/nonexistent",
      longTerm: "/nonexistent",
      shortTerm: "/nonexistent",
    });
    await expect(strategy.dream()).resolves.toBeUndefined();
  });

  it("dreamRequiresExclusiveLock returns true", () => {
    const strategy = createStandardStrategy({
      soul: "/nonexistent",
      safety: "/nonexistent",
      core: "/nonexistent",
      longTerm: "/nonexistent",
      shortTerm: "/nonexistent",
    });
    expect(strategy.dreamRequiresExclusiveLock()).toBe(true);
  });
});
