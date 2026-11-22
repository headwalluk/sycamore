import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Knex } from "knex";
import { createTestDb, insertPrincipal } from "./helpers/db.js";
import { createProgram, getProgram, parseProgramRow } from "../src/programs/queries.js";
import { createConversation, CONVERSATION_ORIGIN } from "../src/chat/turn-manager.js";
import { buildBlockedNotifier } from "../src/programs/blocked-notifier.js";
import type { Program } from "../src/programs/types.js";

const T = "2026-07-03T12:00:00.000Z";

describe("program blocked-notifier", () => {
  let db: Knex;
  let owner: string;

  beforeEach(async () => {
    db = await createTestDb();
    owner = await insertPrincipal(db);
  });

  afterEach(async () => {
    await db.destroy();
  });

  async function makeProgram(): Promise<Program> {
    const { id } = await createProgram(db, {
      ownerPrincipalId: owner,
      name: "vulnerable-plugins",
      prompt: "audit",
      modelAlias: "code",
      schedule: { kind: "interval", intervalSeconds: 3600 },
      maxToolRounds: 50,
    });
    return parseProgramRow((await getProgram(db, id))!);
  }

  it("lands a notice turn in the owner's most-recent active conversation and forwards it", async () => {
    const conversationId = await createConversation(db, {
      principalId: owner,
      title: "chat",
      modelAlias: "code",
      origin: CONVERSATION_ORIGIN.socket,
    });
    const program = await makeProgram();

    const forwarded: Array<{ conversationId: string; turnId: string }> = [];
    const notify = buildBlockedNotifier({
      db,
      forwardTurn: async (cid, tid) => {
        forwarded.push({ conversationId: cid, turnId: tid });
      },
      now: () => T,
    });

    await notify(program, "tool_round_cap");

    const turns = await db("turns").where("conversation_id", conversationId).select("*");
    expect(turns).toHaveLength(1);
    const blocks = JSON.parse(turns[0].assistant_blocks as string) as Array<{ text: string }>;
    expect(blocks[0].text).toContain("vulnerable-plugins");
    expect(blocks[0].text).toContain("50"); // the cap it hit
    expect(turns[0].completed_at).not.toBeNull();

    // Forwarded via the injected bridge hook, with the turn we just landed.
    expect(forwarded).toEqual([{ conversationId, turnId: turns[0].id }]);
  });

  it("skips silently (no throw) when the owner has no active conversation", async () => {
    const program = await makeProgram();
    let forwarded = false;
    const notify = buildBlockedNotifier({
      db,
      forwardTurn: async () => {
        forwarded = true;
      },
      now: () => T,
    });

    await expect(notify(program, "tool_round_cap")).resolves.toBeUndefined();
    expect(forwarded).toBe(false);
    expect(await db("turns").select("*")).toHaveLength(0);
  });

  it("still lands the notice when no forward hook is wired (non-gateway surface)", async () => {
    await createConversation(db, {
      principalId: owner,
      title: "cli",
      modelAlias: "code",
      origin: CONVERSATION_ORIGIN.socket,
    });
    const program = await makeProgram();
    const notify = buildBlockedNotifier({ db, now: () => T });

    await notify(program, "tool_round_cap");
    expect(await db("turns").select("*")).toHaveLength(1);
  });
});
