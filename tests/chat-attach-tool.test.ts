import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { prepareAttachmentStore } from "../src/attachments/store.js";
import { createChatAttachTool } from "../src/tools/chat-attach/tool.js";
import type { Tool, ToolContext } from "../src/tools/types.js";
import type { ChatAttachInput } from "../src/tools/chat-attach/tool.js";
import { createTestDb } from "./helpers/db.js";

describe("the chat_attach tool (M59)", () => {
  let db: Knex;
  let root: string;
  let imagePath: string;
  let tool: Tool<ChatAttachInput, string>;

  const chatContext: ToolContext = {
    env: "test",
    flow: "conversation",
    conversation: { id: "conv-1", turnId: "turn-1" },
    isSocketChat: true,
  };

  beforeEach(async () => {
    db = await createTestDb();
    root = mkdtempSync(join(tmpdir(), "sycamore-chat-attach-"));
    imagePath = join(root, "robot.png");
    writeFileSync(imagePath, "png bytes");
    const data = join(root, "data");
    tool = createChatAttachTool({
      db,
      policy: { maxBytes: 1024, extensions: ["png"], retentionDays: 7, maxPerConversation: 5 },
      paths: { store: await prepareAttachmentStore(data), protectedDirs: [data] },
    });
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  it("attaches a file in a socket chat turn and tells the agent to mention it", async () => {
    const result = await tool.handler({ path: imagePath }, chatContext);
    expect(result.success).toBe(true);
    expect(result.content).toMatch(/^Attached robot\.png \(image\/png, 9 bytes\)/);
    expect(await db("attachments").where("turn_id", "turn-1")).toHaveLength(1);
  });

  it("refuses outside a socket chat turn, such as a program run", async () => {
    const programContext: ToolContext = { ...chatContext, isSocketChat: undefined };
    const result = await tool.handler({ path: imagePath }, programContext);
    expect(result).toMatchObject({ success: false, error: { code: "not_in_chat" } });
    expect(await db("attachments")).toHaveLength(0);
  });

  it("passes a store refusal back to the agent", async () => {
    const result = await tool.handler({ path: join(root, "missing.png") }, chatContext);
    expect(result).toMatchObject({ success: false, error: { code: "not_found" } });
  });

  it("refuses an empty path", async () => {
    const result = await tool.handler({ path: "  " }, chatContext);
    expect(result).toMatchObject({ success: false, error: { code: "no_path" } });
  });

  it("names the allowed types and the size cap in its description", () => {
    expect(tool.description).toMatch(/Allowed types: png; up to 1 KB/);
  });
});
