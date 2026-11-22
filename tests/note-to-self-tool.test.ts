import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createNoteToSelfTool, type NoteToSelfLimits } from "../src/tools/note-to-self/tool.js";
import { isMonologueConversation } from "../src/monologue/conversation.js";
import { countPendingNotes } from "../src/monologue/notes.js";
import type { ToolContext } from "../src/tools/types.js";
import { createTestDb, insertContact, insertConversation, insertPrincipal } from "./helpers/db.js";

const LIMITS: NoteToSelfLimits = {
  noteMaxTokens: 20,
  notesPerConversationPerDay: 2,
  maxPendingNotes: 3,
};

function context(conversationId?: string): ToolContext {
  return {
    env: "test",
    flow: "conversation",
    ...(conversationId && { conversation: { id: conversationId } }),
  } as ToolContext;
}

describe("note_to_self", () => {
  let db: Knex;
  let principalId: string;
  let contactId: string;
  let chatId: string;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db);
    contactId = await insertContact(db, { display_name: "Sam" });
    chatId = await insertConversation(db, principalId, { contact_id: contactId });
  });
  afterEach(async () => {
    await db.destroy();
  });

  function tool(now?: Date, limits: NoteToSelfLimits = LIMITS) {
    return createNoteToSelfTool({
      db,
      limits,
      isMonologueConversation,
      ...(now && { now: () => now }),
    });
  }

  it("writes a note tagged with its source conversation and contact", async () => {
    const result = await tool().handler({ text: "  The WAL fix worked.  " }, context(chatId));

    expect(result.success).toBe(true);
    const rows = (await db("self_notes").select("*")) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      text: "The WAL fix worked.",
      source_conversation_id: chatId,
      source_contact_id: contactId,
      consumed_at: null,
    });
  });

  it("refuses an empty note and a note with no conversation", async () => {
    expect((await tool().handler({ text: "   " }, context(chatId))).error?.code).toBe("empty_note");
    expect((await tool().handler({ text: "hello" }, context())).error?.code).toBe(
      "no_conversation",
    );
    expect(await countPendingNotes(db)).toBe(0);
  });

  it("refuses a note written from inside the monologue", async () => {
    const monologueId = await insertConversation(db, principalId, { origin: "monologue" });
    const result = await tool().handler({ text: "loop" }, context(monologueId));
    expect(result.error?.code).toBe("not_in_monologue");
    expect(await countPendingNotes(db)).toBe(0);
  });

  it("refuses a note over the token limit", async () => {
    const result = await tool().handler({ text: "x".repeat(200) }, context(chatId));
    expect(result.error?.code).toBe("note_too_long");
    expect(result.error?.message).toContain("limit is 20");
  });

  it("caps notes per conversation over a rolling 24 hours", async () => {
    const day1 = new Date("2026-09-28T09:00:00.000Z");
    const roomy = { ...LIMITS, maxPendingNotes: 10 };
    await tool(day1, roomy).handler({ text: "one" }, context(chatId));
    await tool(day1, roomy).handler({ text: "two" }, context(chatId));
    const third = await tool(day1, roomy).handler({ text: "three" }, context(chatId));
    expect(third.error?.code).toBe("conversation_note_limit");

    const otherChat = await insertConversation(db, principalId);
    expect((await tool(day1, roomy).handler({ text: "other" }, context(otherChat))).success).toBe(
      true,
    );

    const nextDay = new Date("2026-09-29T09:30:00.000Z");
    expect((await tool(nextDay, roomy).handler({ text: "later" }, context(chatId))).success).toBe(
      true,
    );
  });

  it("refuses new notes when the unread queue is full", async () => {
    for (let i = 0; i < 3; i++) {
      const conv = await insertConversation(db, principalId);
      await tool().handler({ text: `note ${i}` }, context(conv));
    }
    const result = await tool().handler({ text: "one too many" }, context(chatId));
    expect(result.error?.code).toBe("note_queue_full");
    expect(await countPendingNotes(db)).toBe(3);
  });

  it("is offered to conversations only", () => {
    expect(tool().available_in).toEqual(["conversation"]);
  });
});
