/**
 * A program run whose reply is cut off at max_tokens is a failed run, with
 * the model's own explanation as its summary (snag, 2026-11-06: research
 * and blog programs reported "ok" for six days while writing nothing).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import {
  buildProgramIterationRunner,
  type ProgramRunnerDeps,
} from "../src/programs/run-iteration.js";
import { createProgram, getProgram, parseProgramRow } from "../src/programs/queries.js";
import type { Program } from "../src/programs/types.js";
import type { MemoryStrategy } from "../src/memory/types.js";
import { ToolRegistry } from "../src/tools/registry.js";
import {
  clearProviders,
  registerProvider,
  ModelProvider,
  type ProviderCapabilities,
} from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { createTestDb, insertPrincipal } from "./helpers/db.js";

const EXPLANATION = "My reply was cut off while writing the notes file, so nothing was saved.";

/** First call: cut off mid-`file_write`. Second call: the explanation. */
class CutOffProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  requests: CanonicalRequest[] = [];
  async send(request: CanonicalRequest): Promise<CanonicalResponse> {
    this.requests.push(request);
    const isFirstCall = this.requests.length === 1;
    return {
      content: isFirstCall
        ? [
            { type: "text", text: "Writing the notes now." },
            { type: "tool_use", id: "tu_1", name: "file_write", input: { path: "/tmp/x" } },
          ]
        : [{ type: "text", text: EXPLANATION }],
      stopReason: isFirstCall ? "max_tokens" : "end_turn",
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

describe("a program run cut off at max_tokens", () => {
  let db: Knex;
  let owner: string;
  let provider: CutOffProvider;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
    clearProviders();
    provider = new CutOffProvider();
    registerProvider(provider);
  });

  afterEach(async () => {
    clearProviders();
    await db.destroy();
  });

  function deps(): ProgramRunnerDeps {
    return {
      db,
      memoryStrategy: stubMemoryStrategy(),
      aliases: { fast: "stub/stub-model" },
      getEnabledTools: () => [
        { name: "file_write", description: "write a file", input_schema: { type: "object" } },
      ],
      toolRegistry: new ToolRegistry("test"),
      defaultMaxTokens: 2048,
      strategyName: "standard-2026-04",
    };
  }

  async function program(): Promise<Program> {
    const { id } = await createProgram(db, {
      ownerPrincipalId: owner,
      name: "research",
      prompt: "Research and write up notes.",
      modelAlias: "fast",
      schedule: { kind: "interval", intervalSeconds: 3600 },
      conversationMode: "ephemeral",
      deliveryMode: "silent",
    });
    const row = await getProgram(db, id);
    if (!row) throw new Error("program not created");
    return parseProgramRow(row);
  }

  it("is recorded as failed, naming the call that was lost, with the explanation as summary", async () => {
    const run = buildProgramIterationRunner(deps());

    const outcome = await run(await program());

    expect(outcome.status).toBe("failed");
    expect(outcome.error).toBe(
      "Cut off at max_tokens (2048) partway through `file_write`; that call wasn't run.",
    );
    expect(outcome.summary).toBe(EXPLANATION);
  });

  it("tells the model nobody will answer a question", async () => {
    const run = buildProgramIterationRunner(deps());

    await run(await program());

    const notice = JSON.stringify(provider.requests[1]?.messages.at(-1));
    expect(notice).toContain("scheduled program run");
    expect(notice).not.toContain("ask whether to go ahead");
  });
});
