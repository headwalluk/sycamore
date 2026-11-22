import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prepareAttachmentStore, type AttachmentPaths } from "../src/attachments/store.js";
import { ensureSelfContact } from "../src/contacts/self-contact.js";
import { MONOLOGUE_READ_ONLY_MESSAGE } from "../src/monologue/conversation.js";
import { buildAgentProfile } from "../src/profile/index.js";
import { clearProviders, ModelProvider, registerProvider } from "../src/providers/base.js";
import type { ProviderCapabilities } from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { ChatSocketServer, type ChatSocketDeps } from "../src/socket/server.js";
import type { ServerMessage } from "../src/socket/types.js";
import { createChatAttachTool } from "../src/tools/chat-attach/tool.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createTestDb, insertConversation, insertPrincipal } from "./helpers/db.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);

/** Calls `chat_attach` on the first round, then answers in text. */
class AttachingProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  constructor(private readonly attachPath: string) {
    super();
  }

  async send(request: CanonicalRequest): Promise<CanonicalResponse> {
    const last = request.messages[request.messages.length - 1];
    const isToolResultRound =
      last !== undefined &&
      typeof last.content !== "string" &&
      last.content.some((block) => block.type === "tool_result");
    if (isToolResultRound) {
      return {
        content: [{ type: "text", text: "Here's the robot." }],
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5 },
        model: "stub-model",
        provider: "stub",
      };
    }
    return {
      content: [
        { type: "tool_use", id: "tu_1", name: "chat_attach", input: { path: this.attachPath } },
      ],
      stopReason: "tool_use",
      usage: { inputTokens: 10, outputTokens: 5 },
      model: "stub-model",
      provider: "stub",
    };
  }
}

function uniqueSocketPath(): string {
  return join(tmpdir(), `sycamore-att-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
}

function connect(socketPath: string): Promise<{ socket: Socket; messages: ServerMessage[] }> {
  return new Promise((resolvePromise, reject) => {
    const messages: ServerMessage[] = [];
    let buffer = "";
    const socket = createConnection(socketPath, () => resolvePromise({ socket, messages }));
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) messages.push(JSON.parse(line) as ServerMessage);
      }
    });
    socket.on("error", reject);
  });
}

async function waitFor(
  messages: ServerMessage[],
  type: string,
  fromIndex: number,
): Promise<ServerMessage> {
  for (let tries = 0; tries < 300; tries++) {
    const found = messages.slice(fromIndex).find((message) => message.type === type);
    if (found) return found;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`no ${type} message arrived`);
}

async function send(
  socket: Socket,
  messages: ServerMessage[],
  body: Record<string, unknown>,
  expectedType: string,
): Promise<ServerMessage> {
  const fromIndex = messages.length;
  socket.write(JSON.stringify(body) + "\n");
  return waitFor(messages, expectedType, fromIndex);
}

describe("attachments over the chat socket (M59)", () => {
  let db: Knex;
  let principalId: string;
  let conversationId: string;
  let socketPath: string;
  let server: ChatSocketServer | undefined;
  let root: string;
  let imagePath: string;
  let paths: AttachmentPaths;

  function makeDeps(isEnabled: boolean): ChatSocketDeps {
    const registry = new ToolRegistry("test");
    if (isEnabled) {
      registry.registerAlwaysEnabled(
        createChatAttachTool({
          db,
          policy: { maxBytes: 4096, extensions: ["png"], retentionDays: 7, maxPerConversation: 5 },
          paths,
        }),
      );
    }
    return {
      db,
      memoryStrategy: {
        name: "test",
        description: "test strategy",
        assembleContext: vi.fn().mockResolvedValue([]),
        snapshot: vi.fn().mockResolvedValue({ fingerprint: "", takenAt: Date.now() }),
        consolidateConversation: vi.fn().mockResolvedValue(undefined),
        consolidateTask: vi.fn().mockResolvedValue(undefined),
        dream: vi.fn().mockResolvedValue(undefined),
        compressTurn: vi.fn().mockResolvedValue({}),
        dreamRequiresExclusiveLock: vi.fn().mockReturnValue(true),
      },
      aliases: { default: "stub/stub-model" },
      getEnabledTools: () =>
        registry.getEnabledSchemas().map((schema) => ({
          name: schema.name,
          description: schema.description,
          input_schema: schema.input_schema,
        })),
      toolRegistry: registry,
      defaultMaxTokens: 1024,
      principalId,
      capturesDir: join(root, "captures"),
      shortTermDir: join(root, "short-term"),
      longTermDir: join(root, "long-term"),
      coreMemoryPath: join(root, "core.md"),
      addressBookDir: join(root, "address-book"),
      strategyName: "standard-2026-04",
      maxToolRounds: 20,
      showProgramConversations: false,
      showMonologueConversations: false,
      consolidationConfig: {
        modelAlias: "fast",
        temperature: 0.2,
        thresholdTokens: 8000,
        targetPct: 40,
        minKeepTurns: 8,
        maxTokens: 4096,
      },
      autoTitleConfig: { afterTurns: 0, modelAlias: "fast" },
      defaultLocale: "en-GB",
      globalLocale: undefined,
      hostLocale: undefined,
      agentProfile: buildAgentProfile(
        "wren",
        { displayName: "Wren", tagline: undefined, accentColor: undefined },
        null,
        undefined,
        isEnabled ? { max_bytes: 4096 } : undefined,
      ),
      isAttachmentsEnabled: isEnabled,
    };
  }

  async function startServer(
    isEnabled: boolean,
  ): Promise<{ socket: Socket; messages: ServerMessage[] }> {
    server = new ChatSocketServer(socketPath, makeDeps(isEnabled));
    await server.start();
    const connection = await connect(socketPath);
    await waitFor(connection.messages, "welcome", 0);
    return connection;
  }

  async function chatAndAttach(
    socket: Socket,
    messages: ServerMessage[],
  ): Promise<Extract<ServerMessage, { type: "response" }>> {
    const reply = await send(
      socket,
      messages,
      { type: "chat", conversation_id: conversationId, message: "Draw me a robot" },
      "response",
    );
    if (reply.type !== "response") throw new Error("expected a response");
    return reply;
  }

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db, { display_name: "Paul" });
    const contact = await ensureSelfContact(db, { id: principalId, display_name: "Paul" });
    conversationId = await insertConversation(db, principalId, {
      origin: "socket",
      contact_id: contact.id,
    });
    socketPath = uniqueSocketPath();
    root = mkdtempSync(join(tmpdir(), "sycamore-socket-attachments-"));
    mkdirSync(join(root, "Pictures"));
    imagePath = join(root, "Pictures", "robot.png");
    writeFileSync(imagePath, PNG_BYTES);
    const data = join(root, "data");
    paths = { store: await prepareAttachmentStore(data), protectedDirs: [data] };
    clearProviders();
    registerProvider(new AttachingProvider(imagePath));
  });

  afterEach(async () => {
    if (server) await server.stop();
    server = undefined;
    clearProviders();
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  it("lists the attachments capability and the limit in welcome when attachments are on", async () => {
    const { socket, messages } = await startServer(true);
    const welcome = messages[0];
    expect(welcome.type === "welcome" && welcome.agent.capabilities).toContain("attachments");
    expect(welcome.type === "welcome" && welcome.agent.attachments).toEqual({ max_bytes: 4096 });
    socket.end();
  });

  it("leaves the capability out of welcome when attachments are off", async () => {
    const { socket, messages } = await startServer(false);
    const welcome = messages[0];
    expect(welcome.type === "welcome" && welcome.agent.capabilities).not.toContain("attachments");
    expect(welcome.type === "welcome" && welcome.agent.attachments).toBeUndefined();
    socket.end();
  });

  it("lists a file the agent attached on the response", async () => {
    const { socket, messages } = await startServer(true);
    const reply = await chatAndAttach(socket, messages);

    expect(reply.attachments).toEqual([
      {
        id: expect.stringMatching(/^att_/),
        filename: "robot.png",
        mime: "image/png",
        size_bytes: PNG_BYTES.length,
        sha256: createHash("sha256").update(PNG_BYTES).digest("hex"),
        expires_at: expect.any(String),
        expired: false,
      },
    ]);
    socket.end();
  });

  it("sends the bytes when the client fetches an attachment", async () => {
    const { socket, messages } = await startServer(true);
    const reply = await chatAndAttach(socket, messages);
    const attachmentId = reply.attachments?.[0]?.id;

    const data = await send(
      socket,
      messages,
      { type: "attachment_fetch", conversation_id: conversationId, attachment_id: attachmentId },
      "attachment_data",
    );

    expect(data).toMatchObject({
      type: "attachment_data",
      conversation_id: conversationId,
      attachment_id: attachmentId,
      filename: "robot.png",
      mime: "image/png",
    });
    if (data.type === "attachment_data") {
      expect(Buffer.from(data.data, "base64")).toEqual(PNG_BYTES);
    }
    socket.end();
  });

  it("lists attachments on the assistant record in history", async () => {
    const { socket, messages } = await startServer(true);
    const reply = await chatAndAttach(socket, messages);

    const page = await send(
      socket,
      messages,
      { type: "history", conversation_id: conversationId },
      "history_page",
    );

    if (page.type !== "history_page") throw new Error("expected a history page");
    const assistant = page.messages.find((record) => record.role === "assistant");
    const user = page.messages.find((record) => record.role === "user");
    expect(assistant?.attachments).toEqual(reply.attachments);
    expect(user?.attachments).toBeUndefined();
    socket.end();
  });

  it("refuses a fetch in a conversation the caller can't see, with the attachment id", async () => {
    const { socket, messages } = await startServer(true);
    const reply = await chatAndAttach(socket, messages);
    const attachmentId = reply.attachments?.[0]?.id;
    const strangerId = await insertPrincipal(db, { display_name: "Stranger" });
    const strangersConversation = await insertConversation(db, strangerId, { origin: "socket" });

    const error = await send(
      socket,
      messages,
      {
        type: "attachment_fetch",
        conversation_id: strangersConversation,
        attachment_id: attachmentId,
      },
      "error",
    );
    expect(error).toEqual({
      type: "error",
      message: "Conversation not found",
      attachment_id: attachmentId,
    });
    socket.end();
  });

  it("refuses a fetch in the inner monologue, with the attachment id", async () => {
    server = new ChatSocketServer(socketPath, {
      ...makeDeps(true),
      showMonologueConversations: true,
    });
    await server.start();
    const { socket, messages } = await connect(socketPath);
    await waitFor(messages, "welcome", 0);
    const monologueId = await insertConversation(db, principalId, { origin: "monologue" });

    const error = await send(
      socket,
      messages,
      { type: "attachment_fetch", conversation_id: monologueId, attachment_id: "att_crafted" },
      "error",
    );
    expect(error).toEqual({
      type: "error",
      message: MONOLOGUE_READ_ONLY_MESSAGE,
      attachment_id: "att_crafted",
    });
    socket.end();
  });

  it("refuses a fetch naming another conversation's attachment, with the attachment id", async () => {
    const { socket, messages } = await startServer(true);
    const reply = await chatAndAttach(socket, messages);
    const attachmentId = reply.attachments?.[0]?.id;
    const contactId = (await db("conversations").where("id", conversationId).first())
      .contact_id as string;
    const otherConversation = await insertConversation(db, principalId, {
      origin: "socket",
      contact_id: contactId,
    });

    const error = await send(
      socket,
      messages,
      {
        type: "attachment_fetch",
        conversation_id: otherConversation,
        attachment_id: attachmentId,
      },
      "error",
    );
    expect(error).toEqual({
      type: "error",
      message: "That attachment wasn't found.",
      attachment_id: attachmentId,
    });
    socket.end();
  });

  it("refuses every fetch when attachments are off", async () => {
    const { socket, messages } = await startServer(false);
    const error = await send(
      socket,
      messages,
      { type: "attachment_fetch", conversation_id: conversationId, attachment_id: "att_x" },
      "error",
    );
    expect(error).toEqual({
      type: "error",
      message: "This agent doesn't send attachments.",
      attachment_id: "att_x",
    });
    socket.end();
  });
});
