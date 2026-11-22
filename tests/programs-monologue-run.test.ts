/**
 * Monologue program runs (M50): a program with `conversation_mode =
 * "monologue"` runs in the agent's persistent inner monologue, reads its
 * unread self notes, never gets `note_to_self`, and hands the notes back if
 * the run fails.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Knex } from "knex";
import {
  buildProgramIterationRunner,
  type ProgramRunnerDeps,
} from "../src/programs/run-iteration.js";
import { createProgram, getProgram, parseProgramRow } from "../src/programs/queries.js";
import type { CreateProgramInput, Program } from "../src/programs/types.js";
import { countPendingNotes, insertSelfNote } from "../src/monologue/notes.js";
import { MONOLOGUE_NOTES_HEADING } from "../src/monologue/prompt.js";
import { DEFAULT_CONSOLIDATION_CONFIG } from "../src/memory/consolidation-executor.js";
import { DEFAULT_SWEEP_CONFIG } from "../src/chat/compression-sweep.js";
import { formatTurnsForConsolidation } from "../src/memory/consolidation-prompt.js";
import type { MemoryStrategy } from "../src/memory/types.js";
import { ToolRegistry } from "../src/tools/registry.js";
import {
  clearProviders,
  registerProvider,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { createTestDb, insertContact, insertConversation, insertPrincipal } from "./helpers/db.js";

class StubProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  requests: CanonicalRequest[] = [];
  shouldFail = false;
  async send(request: CanonicalRequest): Promise<CanonicalResponse> {
    this.requests.push(request);
    if (this.shouldFail) throw new Error("provider down");
    return {
      content: [{ type: "text", text: "Reflected." }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      model: "stub-model",
      provider: "stub",
    };
  }
}

function stubMemoryStrategy(): MemoryStrategy {
  return {
    name: "stub",
    description: "Stub for testing",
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

const ENABLED_TOOLS = [
  { name: "note_to_self", description: "leave a note", input_schema: { type: "object" } },
  { name: "date_time", description: "the time", input_schema: { type: "object" } },
];

describe("monologue program runs", () => {
  let db: Knex;
  let root: string;
  let owner: string;
  let provider: StubProvider;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
    root = mkdtempSync(join(tmpdir(), "sycamore-monologue-run-"));
    clearProviders();
    provider = new StubProvider();
    registerProvider(provider);
  });

  afterEach(async () => {
    clearProviders();
    rmSync(root, { recursive: true, force: true });
    await db.destroy();
  });

  function deps(monologueEnabled = true): ProgramRunnerDeps {
    const memoryStrategy = stubMemoryStrategy();
    const aliases = { fast: "stub/stub-model" };
    return {
      db,
      memoryStrategy,
      aliases,
      getEnabledTools: () => ENABLED_TOOLS,
      toolRegistry: new ToolRegistry("test"),
      defaultMaxTokens: 1024,
      strategyName: "standard-2026-04",
      monologue: {
        enabled: monologueEnabled,
        postTurn: {
          db,
          memoryStrategy,
          aliases,
          strategyName: "standard-2026-04",
          shortTermDir: join(root, "short-term"),
          compressionSweepConfig: DEFAULT_SWEEP_CONFIG,
          consolidationConfig: DEFAULT_CONSOLIDATION_CONFIG,
          autoTitleConfig: { afterTurns: 0, modelAlias: "fast" },
        },
      },
    };
  }

  async function program(overrides: Partial<CreateProgramInput> = {}): Promise<Program> {
    const { id } = await createProgram(db, {
      ownerPrincipalId: owner,
      name: "reflect",
      prompt: "Reflect on your day.",
      modelAlias: "fast",
      schedule: { kind: "interval", intervalSeconds: 3600 },
      conversationMode: "monologue",
      deliveryMode: "silent",
      ...overrides,
    });
    const row = await getProgram(db, id);
    if (!row) throw new Error("program not created");
    return parseProgramRow(row);
  }

  async function note(text: string): Promise<void> {
    const contactId = await insertContact(db, { display_name: "Sam" });
    const chatId = await insertConversation(db, owner, { contact_id: contactId });
    await insertSelfNote(db, {
      text,
      sourceConversationId: chatId,
      sourceContactId: contactId,
    });
  }

  function toolNames(request: CanonicalRequest | undefined): string[] {
    return (request?.tools ?? []).map((tool) => tool.name);
  }

  it("runs in the monologue with the unread notes after the prompt, and consumes them", async () => {
    await note("The WAL fix worked on Zee.");
    const run = buildProgramIterationRunner(deps());

    const outcome = await run(await program());

    expect(outcome.status).toBe("ok");
    const conversation = await db("conversations").where("id", outcome.conversationId).first();
    expect(conversation.origin).toBe("monologue");
    const sent = JSON.stringify(provider.requests[0]?.messages);
    expect(sent).toContain("Reflect on your day.");
    expect(sent).toContain(MONOLOGUE_NOTES_HEADING);
    expect(sent).toContain("(from a conversation with Sam): The WAL fix worked on Zee.");
    expect(await countPendingNotes(db)).toBe(0);
  });

  it("never offers the monologue note_to_self, while an ephemeral program keeps it", async () => {
    const run = buildProgramIterationRunner(deps());

    await run(await program());
    await run(await program({ name: "digest", conversationMode: "ephemeral" }));

    expect(toolNames(provider.requests[0])).not.toContain("note_to_self");
    expect(toolNames(provider.requests[0])).toContain("date_time");
    expect(toolNames(provider.requests[1])).toContain("note_to_self");
  });

  it("carries the monologue's history from one run to the next", async () => {
    const run = buildProgramIterationRunner(deps());
    const reflect = await program();

    const first = await run(reflect);
    const second = await run(reflect);

    expect(second.conversationId).toBe(first.conversationId);
    // Run 1's prompt + reply, then run 2's prompt.
    expect(provider.requests[1]?.messages).toHaveLength(3);
  });

  it("refuses to run when the inner monologue is off, leaving the notes alone", async () => {
    await note("waiting");
    const run = buildProgramIterationRunner(deps(false));

    const outcome = await run(await program());

    expect(outcome.status).toBe("failed");
    expect(outcome.error).toContain("[monologue] enabled");
    expect(provider.requests).toHaveLength(0);
    expect(await countPendingNotes(db)).toBe(1);
  });

  it("hands the notes back when the run fails", async () => {
    await note("don't lose me");
    provider.shouldFail = true;
    const run = buildProgramIterationRunner(deps());

    const outcome = await run(await program());

    expect(outcome.status).toBe("failed");
    expect(await countPendingNotes(db)).toBe(1);
  });
});

describe("consolidating a monologue's program turns", () => {
  it("shows a program prompt in full, so the notes survive consolidation", () => {
    const text = formatTurnsForConsolidation([
      {
        sequence: 1,
        trigger: JSON.stringify({
          kind: "program",
          programName: "reflect",
          programId: "p1",
          firedAt: "2026-09-28T10:00:00.000Z",
          prompt: "Reflect.\n\n- The WAL fix worked.",
        }),
        assistant_blocks: JSON.stringify([{ type: "text", text: "Noted." }]),
        tool_results: "[]",
        created_at: "2026-09-28T10:00:00.000Z",
        completed_at: "2026-09-28T10:00:05.000Z",
      },
    ]);
    expect(text).toContain("Program prompt: Reflect.");
    expect(text).toContain("The WAL fix worked.");
  });
});
