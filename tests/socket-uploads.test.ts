import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureSelfContact } from "../src/contacts/self-contact.js";
import { buildAgentProfile } from "../src/profile/index.js";
import { clearProviders, ModelProvider, registerProvider } from "../src/providers/base.js";
import type { ProviderCapabilities } from "../src/providers/base.js";
import type {
  CanonicalMessage,
  CanonicalRequest,
  CanonicalResponse,
} from "../src/providers/types.js";
import { loadDisplayHistory } from "../src/socket/conversation-history.js";
import {
  ChatSocketServer,
  maxLineChars,
  type ChatSocketDeps,
  type SocketUploads,
} from "../src/socket/server.js";
import type { ServerMessage } from "../src/socket/types.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { prepareUploadDirs } from "../src/uploads/arrival.js";
import { buildWaitingFileNote, WAITING_FILE_GUIDANCE } from "../src/uploads/note.js";
import { createTestDb, insertConversation, insertPrincipal } from "./helpers/db.js";

/** Records every request so tests can read the user message the model saw. */
class RecordingProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };
  readonly requests: CanonicalRequest[] = [];

  async send(request: CanonicalRequest): Promise<CanonicalResponse> {
    this.requests.push(request);
    return {
      content: [{ type: "text", text: "Got it." }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      model: "stub-model",
      provider: "stub",
    };
  }
}

function lastUserText(request: CanonicalRequest): string {
  const last = request.messages[request.messages.length - 1] as CanonicalMessage;
  if (typeof last.content === "string") return last.content;
  return last.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

function uniqueSocketPath(): string {
  return join(tmpdir(), `sycamore-upl-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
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

function filePayload(text: string): { data: string; sha256: string } {
  const bytes = Buffer.from(text);
  return {
    data: bytes.toString("base64"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

describe("uploads over the chat socket (M55)", () => {
  let db: Knex;
  let principalId: string;
  let conversationId: string;
  let socketPath: string;
  let server: ChatSocketServer | undefined;
  let root: string;
  let downloads: string;
  let provider: RecordingProvider;

  async function makeUploads(overrides: Partial<SocketUploads> = {}): Promise<SocketUploads> {
    const { staging, quarantine } = await prepareUploadDirs(join(root, "data"));
    return {
      policy: {
        maxBytes: 4096,
        extensions: ["csv", "xlsx"],
        scanner: undefined,
        agentName: "Robin",
      },
      paths: { staging, quarantine, downloads },
      reminderHours: 24,
      reminderMaxMessages: 2,
      ...overrides,
    };
  }

  function makeDeps(uploads: SocketUploads | undefined): ChatSocketDeps {
    const limits =
      uploads === undefined
        ? undefined
        : { max_bytes: uploads.policy.maxBytes, extensions: [...uploads.policy.extensions] };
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
      getEnabledTools: () => [],
      toolRegistry: new ToolRegistry("test"),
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
        "robin",
        { displayName: "Robin", tagline: undefined, accentColor: undefined },
        null,
        limits,
      ),
      uploads,
    };
  }

  async function startServer(
    uploads: SocketUploads | undefined,
  ): Promise<{ socket: Socket; messages: ServerMessage[] }> {
    server = new ChatSocketServer(socketPath, makeDeps(uploads));
    await server.start();
    const connection = await connect(socketPath);
    await waitFor(connection.messages, "welcome", 0);
    return connection;
  }

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db, { display_name: "Sam Carter" });
    const contact = await ensureSelfContact(db, { id: principalId, display_name: "Sam Carter" });
    conversationId = await insertConversation(db, principalId, {
      origin: "socket",
      contact_id: contact.id,
    });
    socketPath = uniqueSocketPath();
    root = mkdtempSync(join(tmpdir(), "sycamore-socket-uploads-"));
    downloads = join(root, "Downloads");
    clearProviders();
    provider = new RecordingProvider();
    registerProvider(provider);
  });

  afterEach(async () => {
    if (server) await server.stop();
    server = undefined;
    clearProviders();
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  it("lists the upload capability and the limits in welcome when uploads are on", async () => {
    const { socket, messages } = await startServer(await makeUploads());
    const welcome = messages[0];
    expect(welcome.type).toBe("welcome");
    if (welcome.type === "welcome") {
      expect(welcome.agent.capabilities).toContain("upload");
      expect(welcome.agent.uploads).toEqual({ max_bytes: 4096, extensions: ["csv", "xlsx"] });
    }
    socket.end();
  });

  it("leaves the capability and limits out of welcome when uploads are off", async () => {
    const { socket, messages } = await startServer(undefined);
    const welcome = messages[0];
    if (welcome.type === "welcome") {
      expect(welcome.agent.capabilities).not.toContain("upload");
      expect(welcome.agent.uploads).toBeUndefined();
    }
    socket.end();
  });

  it("refuses an upload when uploads are off", async () => {
    const { socket, messages } = await startServer(undefined);
    const reply = await send(
      socket,
      messages,
      { type: "upload", conversation_id: conversationId, filename: "q3.csv", ...filePayload("a") },
      "error",
    );
    expect(reply).toEqual({ type: "error", message: "This agent doesn't accept files." });
    socket.end();
  });

  it("saves a file without a message and runs no turn", async () => {
    const { socket, messages } = await startServer(await makeUploads());
    const reply = await send(
      socket,
      messages,
      {
        type: "upload",
        conversation_id: conversationId,
        filename: "q3.csv",
        ...filePayload("a,b\n"),
      },
      "upload_saved",
    );

    expect(reply).toMatchObject({
      type: "upload_saved",
      conversation_id: conversationId,
      filename: "q3.csv",
      saved_path: join(downloads, "q3.csv"),
      size_bytes: 4,
    });
    expect(readFileSync(join(downloads, "q3.csv"), "utf8")).toBe("a,b\n");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    expect(provider.requests).toHaveLength(0);
    socket.end();
  });

  it("runs a turn when the file comes with a message, and the turn carries the note", async () => {
    const { socket, messages } = await startServer(await makeUploads());
    const fromIndex = messages.length;
    socket.write(
      JSON.stringify({
        type: "upload",
        conversation_id: conversationId,
        filename: "q3.csv",
        message: "This is the Q3 data.",
        ...filePayload("a,b\n"),
      }) + "\n",
    );

    await waitFor(messages, "upload_saved", fromIndex);
    await waitFor(messages, "response", fromIndex);
    const types = messages.slice(fromIndex).map((message) => message.type);
    expect(types.indexOf("upload_saved")).toBeLessThan(types.indexOf("response"));

    const seen = lastUserText(provider.requests[0]);
    expect(seen).toContain("This is the Q3 data.");
    expect(seen).toContain(
      `<file_waiting path="${join(downloads, "q3.csv")}" from="Sam Carter" kind="spreadsheet" size="4 bytes" scanned="not scanned"/>`,
    );
    expect(seen).toContain(WAITING_FILE_GUIDANCE);
    socket.end();
  });

  it("keeps the note off the history a client sees", async () => {
    const { socket, messages } = await startServer(await makeUploads());
    const fromIndex = messages.length;
    socket.write(
      JSON.stringify({
        type: "upload",
        conversation_id: conversationId,
        filename: "q3.csv",
        message: "Here it is.",
        ...filePayload("a,b\n"),
      }) + "\n",
    );
    await waitFor(messages, "response", fromIndex);

    const history = await loadDisplayHistory(db, conversationId, {});
    const userRecord = history.messages.find((record) => record.role === "user");
    expect(userRecord?.content).toEqual([{ type: "text", text: "Here it is." }]);
    socket.end();
  });

  it("notes the file on later messages until it is moved", async () => {
    const { socket, messages } = await startServer(await makeUploads({ reminderMaxMessages: 5 }));
    await send(
      socket,
      messages,
      {
        type: "upload",
        conversation_id: conversationId,
        filename: "q3.csv",
        ...filePayload("a,b\n"),
      },
      "upload_saved",
    );

    await send(
      socket,
      messages,
      { type: "chat", message: "Did it arrive?", conversation_id: conversationId },
      "response",
    );
    expect(lastUserText(provider.requests[0])).toContain("<file_waiting");

    renameSync(join(downloads, "q3.csv"), join(root, "filed.csv"));
    await send(
      socket,
      messages,
      { type: "chat", message: "Thanks.", conversation_id: conversationId },
      "response",
    );
    expect(lastUserText(provider.requests[1])).not.toContain("<file_waiting");
    socket.end();
  });

  it("stops noting a file after reminder_max_messages messages", async () => {
    const { socket, messages } = await startServer(await makeUploads({ reminderMaxMessages: 2 }));
    await send(
      socket,
      messages,
      {
        type: "upload",
        conversation_id: conversationId,
        filename: "q3.csv",
        ...filePayload("a,b\n"),
      },
      "upload_saved",
    );

    for (const text of ["one", "two", "three"]) {
      await send(
        socket,
        messages,
        { type: "chat", message: text, conversation_id: conversationId },
        "response",
      );
    }
    expect(lastUserText(provider.requests[0])).toContain("<file_waiting");
    expect(lastUserText(provider.requests[1])).toContain("<file_waiting");
    expect(lastUserText(provider.requests[2])).not.toContain("<file_waiting");
    socket.end();
  });

  it("receives a multi-megabyte upload that arrives in many chunks", async () => {
    const uploads = await makeUploads();
    uploads.policy = { ...uploads.policy, maxBytes: 5 * 1024 * 1024 };
    const { socket, messages } = await startServer(uploads);
    const content = "x".repeat(3 * 1024 * 1024);

    const reply = await send(
      socket,
      messages,
      {
        type: "upload",
        conversation_id: conversationId,
        filename: "big.csv",
        ...filePayload(content),
      },
      "upload_saved",
    );

    expect(reply).toMatchObject({ type: "upload_saved", size_bytes: content.length });
    expect(readFileSync(join(downloads, "big.csv"), "utf8")).toBe(content);
    socket.end();
  });

  it("passes the refusal wording through as an error", async () => {
    const { socket, messages } = await startServer(await makeUploads());
    const reply = await send(
      socket,
      messages,
      {
        type: "upload",
        conversation_id: conversationId,
        filename: "run.exe",
        ...filePayload("MZ"),
      },
      "error",
    );
    expect(reply).toEqual({ type: "error", message: "Robin doesn't accept .exe files." });
    expect(existsSync(downloads)).toBe(false);
    socket.end();
  });

  it("refuses an upload into a conversation the caller doesn't own", async () => {
    const { socket, messages } = await startServer(await makeUploads());
    const otherPrincipal = await insertPrincipal(db, { display_name: "Someone Else" });
    const otherConversation = await insertConversation(db, otherPrincipal, { origin: "socket" });
    const reply = await send(
      socket,
      messages,
      {
        type: "upload",
        conversation_id: otherConversation,
        filename: "q3.csv",
        ...filePayload("a"),
      },
      "error",
    );
    expect(reply).toEqual({ type: "error", message: "Conversation not found" });
    socket.end();
  });

  it("refuses an upload with no conversation_id", async () => {
    const { socket, messages } = await startServer(await makeUploads());
    const reply = await send(
      socket,
      messages,
      { type: "upload", filename: "q3.csv", ...filePayload("a") },
      "error",
    );
    expect(reply.type).toBe("error");
    socket.end();
  });

  it("drops a line over the limit with an error and keeps the connection open", async () => {
    const { socket, messages } = await startServer(undefined);
    const fromIndex = messages.length;
    const limit = maxLineChars(undefined);
    socket.write(`{"type":"chat","message":"${"x".repeat(limit + 10)}"}\n`);
    const reply = await waitFor(messages, "error", fromIndex);
    expect(reply).toEqual({ type: "error", message: "That message is too large to send." });

    const pong = await send(socket, messages, { type: "ping" }, "pong");
    expect(pong.type).toBe("pong");
    socket.end();
  });

  it("still answers a message that arrives in the same write as an over-long line", async () => {
    const { socket, messages } = await startServer(undefined);
    const fromIndex = messages.length;
    const limit = maxLineChars(undefined);
    socket.write(`{"type":"chat","message":"${"x".repeat(limit + 10)}"}\n{"type":"ping"}\n`);

    await waitFor(messages, "error", fromIndex);
    const pong = await waitFor(messages, "pong", fromIndex);
    expect(pong.type).toBe("pong");
    socket.end();
  });

  it("still answers the next message after an over-long line split across writes", async () => {
    const { socket, messages } = await startServer(undefined);
    const fromIndex = messages.length;
    const limit = maxLineChars(undefined);
    socket.write(`{"type":"chat","message":"${"x".repeat(limit + 10)}`);
    await waitFor(messages, "error", fromIndex);
    socket.write(`more of the same line"}\n{"type":"ping"}\n`);

    const pong = await waitFor(messages, "pong", fromIndex);
    expect(pong.type).toBe("pong");
    expect(messages.slice(fromIndex).filter((message) => message.type === "error")).toHaveLength(1);
    socket.end();
  });
});

describe("maxLineChars", () => {
  it("fits the largest upload in base64 when uploads are on", () => {
    const tenMiB = 10 * 1024 * 1024;
    const limit = maxLineChars({
      policy: { maxBytes: tenMiB, extensions: [], scanner: undefined, agentName: "x" },
      paths: { staging: "", quarantine: "", downloads: "" },
      reminderHours: 24,
      reminderMaxMessages: 5,
    });
    expect(limit).toBeGreaterThan(Math.ceil(tenMiB / 3) * 4);
  });
});

describe("buildWaitingFileNote", () => {
  let db: Knex;
  let root: string;

  beforeEach(async () => {
    db = await createTestDb();
    root = mkdtempSync(join(tmpdir(), "sycamore-note-"));
  });

  afterEach(async () => {
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  async function insertUpload(savedPath: string, createdAt: string): Promise<void> {
    await db("uploads").insert({
      id: `upload-${Math.random()}`,
      conversation_id: "conversation-1",
      original_filename: "x",
      saved_path: savedPath,
      size_bytes: 48213,
      sha256: "a".repeat(64),
      scan_result: "clean",
      noted_count: 0,
      created_at: createdAt,
    });
  }

  it("shortens the home directory to ~ and escapes quotes in the path", async () => {
    const home = join(root, "home");
    const savedPath = join(home, "Downloads", 'odd"name.csv');
    mkdirSync(join(home, "Downloads"), { recursive: true });
    writeFileSync(savedPath, "x");
    await insertUpload(savedPath, "2026-10-12T09:00:00.000Z");

    const note = await buildWaitingFileNote(
      db,
      "conversation-1",
      { reminderHours: 24, reminderMaxMessages: 5 },
      new Date("2026-10-12T10:00:00.000Z"),
      home,
    );
    expect(note).toContain(
      '<file_waiting path="~/Downloads/odd&quot;name.csv" from="unknown" kind="spreadsheet" size="47 KB" scanned="clean"/>',
    );
  });

  it("leaves out a file older than reminder_hours", async () => {
    const savedPath = join(root, "old.csv");
    writeFileSync(savedPath, "x");
    await insertUpload(savedPath, "2026-10-10T09:00:00.000Z");

    const note = await buildWaitingFileNote(
      db,
      "conversation-1",
      { reminderHours: 24, reminderMaxMessages: 5 },
      new Date("2026-10-12T10:00:00.000Z"),
    );
    expect(note).toBeUndefined();
  });
});
