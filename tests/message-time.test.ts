/**
 * Time awareness in conversations (M53): the `<sent>` tag on each message,
 * in history replay and on the new message, and the gap between turns.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";
import {
  describeGap,
  renderSentTag,
  withSentTag,
  findPreviousTurnTime,
  renderModelSystemText,
} from "../src/chat/message-time.js";
import { buildChatRequest, loadConversationHistory } from "../src/chat/request-builder.js";
import { formatMessageTime } from "../src/lib/local-time.js";
import type { CanonicalMessage } from "../src/providers/types.js";
import type { MemoryStrategy } from "../src/memory/types.js";

const DEFAULT_SINCE_PREVIOUS_MINUTES = 60;

/** Minutes after a fixed instant, as an ISO string. */
function minutesAfter(minutes: number): string {
  return new Date(Date.parse("2026-10-05T09:00:00.000Z") + minutes * 60_000).toISOString();
}

/** The `<sent>` tag text at the start of a user message. */
function tagOf(message: CanonicalMessage): string {
  if (typeof message.content === "string") throw new Error("expected a tagged message");
  const first = message.content[0];
  if (first.type !== "text") throw new Error("expected a text block first");
  return first.text;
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

describe("formatMessageTime", () => {
  it("renders a short day name, the local date and time, and a zone", () => {
    expect(formatMessageTime("2026-10-09T09:15:00.000Z")).toMatch(
      /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/,
    );
  });

  it("throws on a value that isn't a timestamp", () => {
    expect(() => formatMessageTime("yesterday")).toThrow(/not a timestamp/);
  });
});

describe("describeGap", () => {
  it("gives short gaps in minutes", () => {
    expect(describeGap(1)).toBe("1 minute");
    expect(describeGap(45)).toBe("45 minutes");
    expect(describeGap(119)).toBe("119 minutes");
  });

  it("gives gaps from two hours in hours", () => {
    expect(describeGap(120)).toBe("2 hours");
    expect(describeGap(5 * 60 + 20)).toBe("5 hours");
  });

  it("gives gaps from two days in days, then weeks, then months", () => {
    expect(describeGap(3 * 24 * 60)).toBe("3 days");
    expect(describeGap(15 * 24 * 60)).toBe("2 weeks");
    expect(describeGap(100 * 24 * 60)).toBe("3 months");
  });
});

describe("renderSentTag", () => {
  it("has only `at` when there's no previous turn", () => {
    const tag = renderSentTag(minutesAfter(0), null, DEFAULT_SINCE_PREVIOUS_MINUTES);
    expect(tag).toBe(`<sent at="${formatMessageTime(minutesAfter(0))}"/>`);
  });

  it("leaves out since_previous below the threshold", () => {
    const tag = renderSentTag(minutesAfter(59), minutesAfter(0), DEFAULT_SINCE_PREVIOUS_MINUTES);
    expect(tag).not.toContain("since_previous");
  });

  it("adds since_previous at the threshold and above", () => {
    const atThreshold = renderSentTag(minutesAfter(60), minutesAfter(0), 60);
    expect(atThreshold).toContain('since_previous="60 minutes"');
    const threeDays = renderSentTag(minutesAfter(3 * 24 * 60), minutesAfter(0), 60);
    expect(threeDays).toContain('since_previous="3 days"');
  });

  it("follows the threshold it's given", () => {
    expect(renderSentTag(minutesAfter(20), minutesAfter(0), 15)).toContain(
      'since_previous="20 minutes"',
    );
  });
});

describe("withSentTag", () => {
  it("turns plain text into a tag block and a text block", () => {
    const tagged = withSentTag({ role: "user", content: "Hello" }, "<sent/>");
    expect(tagged.content).toEqual([
      { type: "text", text: "<sent/>" },
      { type: "text", text: "Hello" },
    ]);
  });

  it("puts the tag in front of existing blocks", () => {
    const image = { type: "image" as const, media_type: "image/png", data: "eA==" };
    const tagged = withSentTag(
      { role: "user", content: [{ type: "text", text: "Look" }, image] },
      "<sent/>",
    );
    expect(tagged.content).toEqual([
      { type: "text", text: "<sent/>" },
      { type: "text", text: "Look" },
      image,
    ]);
  });
});

describe("message times in conversations", () => {
  let db: Knex;
  let convId: string;

  beforeEach(async () => {
    db = await createTestDb();
    const principalId = await insertPrincipal(db);
    convId = await insertConversation(db, principalId);
  });

  afterEach(async () => {
    await db.destroy();
  });

  /** A completed human turn at `minutes` after the fixed instant. */
  async function humanTurn(sequence: number, minutes: number, text: string): Promise<void> {
    await insertTurn(db, convId, sequence, {
      trigger: JSON.stringify({ kind: "human", text }),
      created_at: minutesAfter(minutes),
      completed_at: minutesAfter(minutes + 1),
      assistant_blocks: JSON.stringify([{ type: "text", text: `reply to ${text}` }]),
    });
  }

  it("tags turns minutes apart with `at` only", async () => {
    await humanTurn(1, 0, "first");
    await humanTurn(2, 5, "second");

    const history = await loadConversationHistory(db, convId);
    expect(tagOf(history[0])).toBe(`<sent at="${formatMessageTime(minutesAfter(0))}"/>`);
    expect(tagOf(history[2])).toBe(`<sent at="${formatMessageTime(minutesAfter(5))}"/>`);
  });

  it("tags a turn days after the one before with since_previous", async () => {
    await humanTurn(1, 0, "first");
    await humanTurn(2, 3 * 24 * 60, "much later");

    const history = await loadConversationHistory(db, convId);
    expect(tagOf(history[2])).toContain('since_previous="3 days"');
  });

  it("tags a compressed turn from its created_at", async () => {
    await humanTurn(1, 0, "a long paste");
    await db("turns").where("sequence", 1).update({ trigger_summary: "Pasted a long log." });

    const history = await loadConversationHistory(db, convId);
    expect(history[0].content).toEqual([
      { type: "text", text: `<sent at="${formatMessageTime(minutesAfter(0))}"/>` },
      { type: "text", text: "Pasted a long log." },
    ]);
  });

  it("measures the first turn after the watermark from the consolidated turn before it", async () => {
    await humanTurn(1, 0, "consolidated");
    await humanTurn(2, 2 * 24 * 60, "after the watermark");

    const history = await loadConversationHistory(db, convId, 1);
    expect(history).toHaveLength(2);
    expect(tagOf(history[0])).toContain('since_previous="2 days"');
  });

  it("counts a turn of any kind as the previous turn", async () => {
    await humanTurn(1, 0, "first");
    await insertTurn(db, convId, 2, {
      trigger_kind: "event",
      trigger: JSON.stringify({ kind: "event", eventKind: "mail" }),
      created_at: minutesAfter(3 * 24 * 60),
      completed_at: minutesAfter(3 * 24 * 60 + 1),
    });
    await humanTurn(3, 3 * 24 * 60 + 10, "just after the event");

    const history = await loadConversationHistory(db, convId);
    const lastUser = history.filter((message) => message.role === "user").at(-1);
    if (lastUser === undefined) throw new Error("expected a user message");
    expect(tagOf(lastUser)).not.toContain("since_previous");
  });

  it("ignores a turn that never completed", async () => {
    await humanTurn(1, 0, "first");
    await insertTurn(db, convId, 2, { created_at: minutesAfter(2 * 24 * 60) });
    expect(await findPreviousTurnTime(db, convId)).toBe(minutesAfter(0));
  });

  it("tags the new message the same way it's tagged when replayed later", async () => {
    await humanTurn(1, 0, "first");
    const sentAt = minutesAfter(4 * 24 * 60);

    const request = await buildChatRequest(
      {
        conversationId: convId,
        userMessage: { role: "user", content: "back again" },
        userMessageSentAt: sentAt,
        target: { provider: "anthropic", model: "test" },
        tools: [],
        maxTokens: 1024,
      },
      db,
      stubMemoryStrategy(),
    );
    const sent = request.messages.at(-1);
    if (sent === undefined) throw new Error("expected the new message");
    expect(tagOf(sent)).toContain('since_previous="4 days"');

    await insertTurn(db, convId, 2, {
      trigger: JSON.stringify({ kind: "human", text: "back again" }),
      created_at: sentAt,
      completed_at: minutesAfter(4 * 24 * 60 + 1),
    });
    const replayed = await loadConversationHistory(db, convId);
    expect(replayed[2]).toEqual(sent);
  });

  it("explains the tags in a system block", async () => {
    const request = await buildChatRequest(
      {
        conversationId: null,
        userMessage: { role: "user", content: "hi" },
        userMessageSentAt: minutesAfter(0),
        target: { provider: "anthropic", model: "test" },
        tools: [],
        maxTokens: 1024,
      },
      db,
      stubMemoryStrategy(),
    );
    const note = request.system.find((block) => block.text.startsWith("## Message times"));
    expect(note?.text).toContain("Never write a `<sent>` tag");
  });

  it("names the model, provider and alias in a system block", async () => {
    const request = await buildChatRequest(
      {
        conversationId: null,
        userMessage: { role: "user", content: "hi" },
        userMessageSentAt: minutesAfter(0),
        target: { provider: "anthropic", model: "claude-opus-5-5" },
        modelAlias: "chat",
        tools: [],
        maxTokens: 1024,
      },
      db,
      stubMemoryStrategy(),
    );
    const note = request.system.find((block) => block.text.startsWith("## Model"));
    expect(note?.text).toContain(
      "You are running on `claude-opus-5-5` from the `anthropic` provider, through the `chat` alias.",
    );
  });
});

describe("renderModelSystemText", () => {
  it("leaves the alias out when there isn't one", () => {
    expect(
      renderModelSystemText({ provider: "openrouter", model: "x-ai/grok-5" }, undefined),
    ).toContain(
      "You are running on `x-ai/grok-5` from the `openrouter` provider. Sycamore adds this line",
    );
  });
});
