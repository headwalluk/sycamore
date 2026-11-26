import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { existsSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, userInfo } from "node:os";
import type { Knex } from "knex";
import { ChatSocketServer, type ChatSocketDeps } from "../src/socket/server.js";
import type { ServerMessage } from "../src/socket/types.js";
import { CHAT_PROTOCOL_VERSION } from "../src/socket/types.js";
import { createTestDb, insertPrincipal, insertConversation, insertTurn } from "./helpers/db.js";
import { ensureSelfContact } from "../src/contacts/self-contact.js";
import { clearProviders, registerProvider, ModelProvider } from "../src/providers/base.js";
import type { ProviderCapabilities } from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { hasUnconsolidatedTurns } from "../src/memory/consolidation-executor.js";
import { buildAgentProfile } from "../src/profile/index.js";
import type { Tool } from "../src/tools/types.js";

// ── Stub provider ────────────────────────────────────────────────

class StubProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: false,
  };

  async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
    return {
      content: [{ type: "text", text: "Hello from stub provider!" }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      model: "stub-model",
      provider: "stub",
    };
  }
}

// ── Helpers ──────────────────────────────────────────────────────

function uniqueSocketPath(): string {
  return join(tmpdir(), `sycamore-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
}

/** Reverse-resolve a gid to its group name via /etc/group, or null. */
function groupNameForGid(gid: number): string | null {
  let groupName: string | null = null;
  for (const line of readFileSync("/etc/group", "utf8").split("\n")) {
    const fields = line.split(":");
    if (fields.length >= 3 && Number(fields[2]) === gid) {
      groupName = fields[0];
      break;
    }
  }
  return groupName;
}

function connectAndRead(
  socketPath: string,
): Promise<{ socket: Socket; messages: ServerMessage[] }> {
  return new Promise((resolve, reject) => {
    const messages: ServerMessage[] = [];
    let buffer = "";
    const socket = createConnection(socketPath, () => {
      resolve({ socket, messages });
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          messages.push(JSON.parse(line) as ServerMessage);
        }
      }
    });

    socket.on("error", reject);
  });
}

function sendAndWaitForResponse(
  socket: Socket,
  msg: Record<string, unknown>,
  messages: ServerMessage[],
  expectedType: string,
): Promise<ServerMessage> {
  return new Promise((resolve) => {
    const startLen = messages.length;
    socket.write(JSON.stringify(msg) + "\n");

    const check = setInterval(() => {
      const found = messages.slice(startLen).find((message) => message.type === expectedType);
      if (found) {
        clearInterval(check);
        resolve(found);
      }
    }, 10);
  });
}

// ── Tests ────────────────────────────────────────────────────────

describe("ChatSocketServer", () => {
  let db: Knex;
  let principalId: string;
  let socketPath: string;
  let server: ChatSocketServer;

  function makeDeps(overrides: Partial<ChatSocketDeps> = {}): ChatSocketDeps {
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
      capturesDir: join(tmpdir(), `sycamore-test-captures-${Date.now()}`),
      shortTermDir: join(tmpdir(), `sycamore-test-shortterm-${Date.now()}`),
      longTermDir: join(tmpdir(), `sycamore-test-longterm-${Date.now()}`),
      coreMemoryPath: join(tmpdir(), `sycamore-test-core-${Date.now()}.md`),
      addressBookDir: join(tmpdir(), `sycamore-test-addressbook-${Date.now()}`),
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
      autoTitleConfig: {
        afterTurns: 0, // disabled in socket tests by default
        modelAlias: "fast",
      },
      defaultLocale: "en-GB",
      globalLocale: undefined,
      hostLocale: undefined,
      agentProfile: buildAgentProfile(
        "testagent",
        { displayName: undefined, tagline: undefined, accentColor: undefined },
        null,
      ),
      ...overrides,
    };
  }

  async function seedSelfContact(): Promise<string> {
    const contact = await ensureSelfContact(db, { id: principalId, display_name: "Test User" });
    return contact.id;
  }

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db, { display_name: "Test User" });
    socketPath = uniqueSocketPath();

    clearProviders();
    registerProvider(new StubProvider());
  });

  afterEach(async () => {
    if (server) {
      await server.stop();
    }
    clearProviders();
    await db.destroy();
  });

  it("creates socket file on start and removes it on stop", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();
    expect(existsSync(socketPath)).toBe(true);

    await server.stop();
    expect(existsSync(socketPath)).toBe(false);
  });

  it("stop() resolves promptly while a client is still connected", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    // A long-lived client (sycamore-web holds its connection open) must not
    // hold shutdown hostage: server.close() alone waits for it forever.
    const { socket } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const clientClosed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    const stopped = server.stop().then(() => "stopped" as const);
    const timedOut = new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), 2000),
    );

    expect(await Promise.race([stopped, timedOut])).toBe("stopped");
    await clientClosed;
    expect(existsSync(socketPath)).toBe(false);
  });

  it("chowns the socket to [chat].socket_group when configured", async () => {
    // Chowning to a group the runner already belongs to is always
    // permitted, so use the process's own primary gid. Reverse-resolve
    // it to a name via /etc/group; skip if this host doesn't list it
    // (some CI users have a dynamic gid with no /etc/group entry).
    const primaryGid = process.getgid?.();
    const groupName = primaryGid === undefined ? null : groupNameForGid(primaryGid);
    if (groupName === null) {
      return; // environment can't support the assertion — skip, don't fail
    }

    server = new ChatSocketServer(socketPath, makeDeps(), groupName);
    await server.start();

    expect(statSync(socketPath).gid).toBe(primaryGid);
  });

  it("starts anyway when [chat].socket_group names an unknown group (warn, not fatal)", async () => {
    // A misconfigured socket_group must not take the daemon down — the
    // chat socket is an optional surface. The socket is still created;
    // it just keeps its default group, so group members can't connect
    // until the operator fixes the config.
    server = new ChatSocketServer(socketPath, makeDeps(), "sycamore-no-such-group-xyz");
    await expect(server.start()).resolves.toBeUndefined();
    expect(existsSync(socketPath)).toBe(true);
    // Left in the process's default (primary) group — never chowned.
    const primaryGid = process.getgid?.();
    if (primaryGid !== undefined) {
      expect(statSync(socketPath).gid).toBe(primaryGid);
    }
  });

  it("sends welcome message on client connect", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);

    // Wait briefly for the welcome message.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages.length).toBeGreaterThanOrEqual(1);
    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].protocol_version).toBe(CHAT_PROTOCOL_VERSION);
      expect(messages[0].principal).toBe("Test User");
      expect(messages[0].principal_id).toBe(principalId);
    }

    socket.end();
  });

  it("includes the agent profile and capabilities in welcome (protocol 3)", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].protocol_version).toBe(3);
      expect(messages[0].agent.name).toBe("testagent");
      expect(messages[0].agent.capabilities).toEqual([
        "conversations",
        "history",
        "park",
        "finalize",
        "progress",
        "locale",
      ]);
      expect(messages[0].agent).not.toHaveProperty("avatar");
    }

    socket.end();
  });

  it("replies to avatar with avatar: null when no avatar is configured", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const reply = await sendAndWaitForResponse(
      socket,
      { type: "avatar" },
      messages,
      "avatar_image",
    );
    expect(reply).toEqual({ type: "avatar_image", avatar: null });

    socket.end();
  });

  it("replies to avatar with the image whose digest welcome advertised", async () => {
    const imageBytes = Buffer.from("not really an image, the socket doesn't care");
    const agentProfile = buildAgentProfile(
      "testagent",
      { displayName: "Test Agent", tagline: undefined, accentColor: "#123ABC" },
      {
        bytes: imageBytes,
        sha256: "ab".repeat(32),
        mime: "image/png",
        width: 128,
        height: 128,
      },
    );
    server = new ChatSocketServer(socketPath, makeDeps({ agentProfile }));
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const welcome = messages[0];
    expect(welcome.type).toBe("welcome");
    if (welcome.type !== "welcome") return;
    expect(welcome.agent.display_name).toBe("Test Agent");
    expect(welcome.agent.accent_color).toBe("#123ABC");
    expect(welcome.agent.capabilities).toContain("avatar");
    expect(welcome.agent.avatar?.bytes).toBe(imageBytes.length);

    const reply = await sendAndWaitForResponse(
      socket,
      { type: "avatar" },
      messages,
      "avatar_image",
    );
    if (reply.type !== "avatar_image" || reply.avatar === null) {
      throw new Error("expected an avatar_image reply carrying an image");
    }
    expect(reply.avatar.sha256).toBe(welcome.agent.avatar?.sha256);
    expect(reply.avatar.mime).toBe("image/png");
    expect(Buffer.from(reply.avatar.data, "base64").equals(imageBytes)).toBe(true);

    socket.end();
  });

  it("includes active conversation in welcome if one exists", async () => {
    const convId = await insertConversation(db, principalId, { title: "Existing Chat" });

    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].conversation_id).toBe(convId);
      expect(messages[0].conversation_title).toBe("Existing Chat");
    }

    socket.end();
  });

  it("sends the resumed conversation's own locale in welcome", async () => {
    await insertConversation(db, principalId, { title: "French Chat", locale: "fr-FR" });

    server = new ChatSocketServer(socketPath, makeDeps({ globalLocale: "en-US" }));
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].locale).toBe("fr-FR");
      expect(messages[0].locale_source).toBe("conversation");
    }

    socket.end();
  });

  it("sends the inherited locale in welcome when the conversation has none of its own", async () => {
    await insertConversation(db, principalId, { title: "Plain Chat" });

    server = new ChatSocketServer(socketPath, makeDeps({ globalLocale: "en-US" }));
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].locale).toBe("en-US");
      expect(messages[0].locale_source).toBe("global");
    }

    socket.end();
  });

  it("sends the fallback locale in welcome when there is no conversation to resume", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].conversation_id).toBeNull();
      expect(messages[0].locale).toBe("en-GB");
      expect(messages[0].locale_source).toBe("fallback");
    }

    socket.end();
  });

  it("skips gateway conversations when picking the welcome conversation (M27.D5)", async () => {
    // Native conversation exists but a more-recent WhatsApp
    // conversation would otherwise win the "most-recent-active"
    // race. Welcome should pick the native one.
    const nativeConv = await insertConversation(db, principalId, { title: "CLI chat" });
    const waConv = await insertConversation(db, principalId, { title: "WhatsApp chat" });
    await db("conversations")
      .where("id", waConv)
      .update({
        gateway_kind: "whatsapp",
        gateway_peer_id: "447700900111@s.whatsapp.net",
        origin: "whatsapp",
        updated_at: new Date(Date.now() + 1000).toISOString(),
      });

    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].conversation_id).toBe(nativeConv);
      expect(messages[0].conversation_id).not.toBe(waConv);
    }

    socket.end();
  });

  it("welcome conversation_id is null when only gateway conversations exist (M27.D5)", async () => {
    // No native conversation for this principal — the welcome
    // shouldn't fall back to the gateway one, it should report null
    // so the CLI prompts for a fresh conversation.
    const waConv = await insertConversation(db, principalId, { title: "WhatsApp chat" });
    await db("conversations").where("id", waConv).update({
      gateway_kind: "whatsapp",
      gateway_peer_id: "447700900111@s.whatsapp.net",
      origin: "whatsapp",
    });

    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].conversation_id).toBeNull();
    }

    socket.end();
  });

  it("skips cron conversations when picking the welcome conversation", async () => {
    // A silent cron creates a *native* (non-gateway) ephemeral
    // conversation tagged origin="cron". Before the origin column, the
    // welcome's gateway_kind-IS-NULL filter matched it, so a fresh
    // `sycamore chat` / TUI session resumed straight into the cron's
    // thread (observed: "<cron-name> (cron)"). The origin filter must
    // exclude it and pick the operator's socket conversation instead.
    const socketConv = await insertConversation(db, principalId, { title: "CLI chat" });
    const cronConv = await insertConversation(db, principalId, {
      title: "larkspur-roadmap-digest (cron)",
      origin: "cron",
      // More recent than the socket conversation — it would win a
      // naive "most-recent-active" race.
      updated_at: new Date(Date.now() + 1000).toISOString(),
    });

    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages[0].type).toBe("welcome");
    if (messages[0].type === "welcome") {
      expect(messages[0].conversation_id).toBe(socketConv);
      expect(messages[0].conversation_id).not.toBe(cronConv);
    }

    socket.end();
  });

  it("handles a chat message and returns a response", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const response = await sendAndWaitForResponse(
      socket,
      { type: "chat", message: "Hello!" },
      messages,
      "response",
    );

    expect(response.type).toBe("response");
    if (response.type === "response") {
      expect(response.content).toEqual([{ type: "text", text: "Hello from stub provider!" }]);
      expect(response.model).toBe("stub-model");
      expect(response.provider).toBe("stub");
      expect(response.conversation_id).toBeTruthy();
      expect(response.turn_id).toBeTruthy();
      expect(response.elapsed_ms).toBeGreaterThanOrEqual(0);
    }

    socket.end();
  });

  it("tells the model who is on the socket with a 'You are speaking with' anchor", async () => {
    const sentRequests: CanonicalRequest[] = [];
    class RecordingProvider extends StubProvider {
      override async send(request: CanonicalRequest): Promise<CanonicalResponse> {
        sentRequests.push(request);
        return super.send(request);
      }
    }
    clearProviders();
    registerProvider(new RecordingProvider());
    await seedSelfContact();

    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await sendAndWaitForResponse(
      socket,
      { type: "chat", message: "Who am I?" },
      messages,
      "response",
    );

    const systemText = (sentRequests[0]?.system ?? []).map((block) => block.text).join("\n");
    expect(systemText).toContain("You are speaking with Test User");

    socket.end();
  });

  it("creates a new conversation on 'new' message", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const ack = await sendAndWaitForResponse(socket, { type: "new" }, messages, "new_conversation");

    expect(ack.type).toBe("new_conversation");
    if (ack.type === "new_conversation") {
      expect(ack.conversation_id).toBeTruthy();
    }

    socket.end();
  });

  it("sends the inherited locale with new_conversation, not the previous conversation's", async () => {
    await insertConversation(db, principalId, { title: "French Chat", locale: "fr-FR" });

    server = new ChatSocketServer(socketPath, makeDeps({ hostLocale: "de-DE" }));
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const ack = await sendAndWaitForResponse(socket, { type: "new" }, messages, "new_conversation");

    expect(ack.type).toBe("new_conversation");
    if (ack.type === "new_conversation") {
      expect(ack.locale).toBe("de-DE");
      expect(ack.locale_source).toBe("host");
    }

    socket.end();
  });

  it("responds with pong to ping", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const pong = await sendAndWaitForResponse(socket, { type: "ping" }, messages, "pong");

    expect(pong.type).toBe("pong");
    socket.end();
  });

  // ── Admission and backpressure (SEC-03) ─────────────────────────

  /** A provider whose replies wait until the test lets them go. */
  function blockingProvider(): { release: () => void; started: () => number } {
    let releaseAll: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    let startedCount = 0;
    class BlockingProvider extends StubProvider {
      override async send(request: CanonicalRequest): Promise<CanonicalResponse> {
        startedCount++;
        await gate;
        return super.send(request);
      }
    }
    clearProviders();
    registerProvider(new BlockingProvider());
    return { release: () => releaseAll(), started: () => startedCount };
  }

  async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("timed out waiting");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("answers a frame over the connection's handler budget with an error, then serves it once a slot frees", async () => {
    const provider = blockingProvider();
    const contactId = await seedSelfContact();
    const first = await insertConversation(db, principalId, { contact_id: contactId });
    const second = await insertConversation(db, principalId, { contact_id: contactId });
    server = new ChatSocketServer(
      socketPath,
      makeDeps({ admissionLimits: { MAX_HANDLERS_PER_CONNECTION: 2 } }),
    );
    await server.start();
    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    for (const conversationId of [first, second]) {
      socket.write(
        JSON.stringify({ type: "chat", message: "hi", conversation_id: conversationId }) + "\n",
      );
    }
    await waitUntil(() => provider.started() === 2);

    const refusal = await sendAndWaitForResponse(socket, { type: "ping" }, messages, "error");
    expect(refusal.type === "error" && refusal.message).toMatch(
      /Too many requests are still running/,
    );
    // A refused fetch says which attachment, so a client with several in flight can retry it.
    const fetchRefusal = await sendAndWaitForResponse(
      socket,
      { type: "attachment_fetch", attachment_id: "att-robin-1" },
      messages,
      "error",
    );
    expect(fetchRefusal.type === "error" && fetchRefusal.attachment_id).toBe("att-robin-1");

    provider.release();
    await waitUntil(() => messages.filter((message) => message.type === "response").length === 2);
    const pong = await sendAndWaitForResponse(socket, { type: "ping" }, messages, "pong");
    expect(pong.type).toBe("pong");
    socket.end();
  });

  it("answers a frame over the daemon-wide budget with an error, whichever connection sent it", async () => {
    const provider = blockingProvider();
    const contactId = await seedSelfContact();
    const conversationId = await insertConversation(db, principalId, { contact_id: contactId });
    server = new ChatSocketServer(
      socketPath,
      makeDeps({ admissionLimits: { MAX_HANDLERS_TOTAL: 1 } }),
    );
    await server.start();
    const busy = await connectAndRead(socketPath);
    const other = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    busy.socket.write(
      JSON.stringify({ type: "chat", message: "hi", conversation_id: conversationId }) + "\n",
    );
    await waitUntil(() => provider.started() === 1);

    const refusal = await sendAndWaitForResponse(
      other.socket,
      { type: "ping" },
      other.messages,
      "error",
    );
    expect(refusal.type === "error" && refusal.message).toMatch(/handling too many requests/);

    provider.release();
    await waitUntil(() => busy.messages.some((message) => message.type === "response"));
    busy.socket.end();
    other.socket.end();
  });

  it("closes a client that stops reading once its backlog has stalled", async () => {
    const imageBytes = randomBytes(2 * 1024 * 1024);
    const agentProfile = buildAgentProfile(
      "testagent",
      { displayName: "Test Agent", tagline: undefined, accentColor: "#123ABC" },
      { bytes: imageBytes, sha256: "cd".repeat(32), mime: "image/png", width: 128, height: 128 },
    );
    server = new ChatSocketServer(
      socketPath,
      makeDeps({
        agentProfile,
        admissionLimits: { OUTBOUND_SOFT_LIMIT_BYTES: 1024, OUTBOUND_STALL_MS: 100 },
      }),
    );
    await server.start();
    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    socket.on("error", () => undefined); // a reset is expected

    socket.pause();
    for (let request = 0; request < 20; request++) {
      socket.write(JSON.stringify({ type: "avatar" }) + "\n");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    socket.resume();

    await closed;
    const avatarReplies = messages.filter((message) => message.type === "avatar_image").length;
    expect(avatarReplies).toBeLessThan(20);
  });

  it("answers malformed JSON shapes with an error and keeps serving the connection", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const malformedLines = [
      "null",
      "42",
      '"chat"',
      "[]",
      "{}",
      '{"type":42}',
      '{"type":"chat","message":42}',
      '{"type":"history","conversation_id":7}',
      '{"type":"history","limit":"10"}',
    ];
    for (const line of malformedLines) {
      const startLen = messages.length;
      socket.write(line + "\n");
      await vi.waitFor(() => expect(messages.length).toBeGreaterThan(startLen));
      expect(messages[startLen].type).toBe("error");
    }

    const pong = await sendAndWaitForResponse(socket, { type: "ping" }, messages, "pong");
    expect(pong.type).toBe("pong");
    socket.end();
  });

  it("marks a chat turn as failed when the provider throws, so the conversation isn't left busy", async () => {
    class FailingProvider extends StubProvider {
      override async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
        throw new Error("provider exploded");
      }
    }
    clearProviders();
    registerProvider(new FailingProvider());
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const err = await sendAndWaitForResponse(
      socket,
      { type: "chat", message: "hello" },
      messages,
      "error",
    );
    if (err.type === "error") expect(err.message).toBe("provider exploded");

    const turns = await db("turns").select("completed_at", "assistant_blocks");
    expect(turns).toHaveLength(1);
    expect(turns[0].completed_at).not.toBeNull();
    expect(String(turns[0].assistant_blocks)).toContain("provider exploded");
    socket.end();
  });

  it("runs two chats in the same conversation one after the other, not at once", async () => {
    let concurrentSends = 0;
    let maxConcurrentSends = 0;
    class SlowProvider extends StubProvider {
      override async send(request: CanonicalRequest): Promise<CanonicalResponse> {
        concurrentSends++;
        maxConcurrentSends = Math.max(maxConcurrentSends, concurrentSends);
        await new Promise((resolve) => setTimeout(resolve, 100));
        concurrentSends--;
        return super.send(request);
      }
    }
    clearProviders();
    registerProvider(new SlowProvider());
    const contactId = await seedSelfContact();
    const convId = await insertConversation(db, principalId, { contact_id: contactId });
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const first = await connectAndRead(socketPath);
    const second = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    await Promise.all([
      sendAndWaitForResponse(
        first.socket,
        { type: "chat", message: "one", conversation_id: convId },
        first.messages,
        "response",
      ),
      sendAndWaitForResponse(
        second.socket,
        { type: "chat", message: "two", conversation_id: convId },
        second.messages,
        "response",
      ),
    ]);

    expect(maxConcurrentSends).toBe(1);
    const turns = await db("turns")
      .where("conversation_id", convId)
      .orderBy("sequence")
      .select("sequence", "completed_at");
    expect(turns.map((turn) => turn.sequence)).toEqual([1, 2]);
    expect(turns.every((turn) => turn.completed_at !== null)).toBe(true);
    first.socket.end();
    second.socket.end();
  });

  it("waits for a running turn before parking its conversation", async () => {
    class SlowProvider extends StubProvider {
      override async send(request: CanonicalRequest): Promise<CanonicalResponse> {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return super.send(request);
      }
    }
    clearProviders();
    registerProvider(new SlowProvider());
    const contactId = await seedSelfContact();
    const convId = await insertConversation(db, principalId, { contact_id: contactId });
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const chatter = await connectAndRead(socketPath);
    const parker = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));
    chatter.socket.write(
      JSON.stringify({ type: "chat", message: "slow one", conversation_id: convId }) + "\n",
    );
    await vi.waitFor(async () => {
      expect(await db("turns").where("conversation_id", convId).count({ n: "*" }).first()).toEqual({
        n: 1,
      });
    });

    // The park's reply (parked, or an error) only comes once the turn is done.
    const startLen = parker.messages.length;
    parker.socket.write(JSON.stringify({ type: "park", conversation_id: convId }) + "\n");
    await vi.waitFor(() => expect(parker.messages.length).toBeGreaterThan(startLen), {
      timeout: 5000,
    });

    const turn = await db("turns").where("conversation_id", convId).first("completed_at");
    expect(turn?.completed_at).not.toBeNull();
    chatter.socket.end();
    parker.socket.end();
  });

  it("stop() lets a running chat turn finish and refuses new messages meanwhile", async () => {
    class SlowProvider extends StubProvider {
      override async send(request: CanonicalRequest): Promise<CanonicalResponse> {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return super.send(request);
      }
    }
    clearProviders();
    registerProvider(new SlowProvider());
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.write(JSON.stringify({ type: "chat", message: "slow one" }) + "\n");
    await vi.waitFor(async () => {
      expect(await db("turns").count({ n: "*" }).first()).toEqual({ n: 1 });
    });

    const stopping = server.stop(5000);
    socket.write(JSON.stringify({ type: "ping" }) + "\n");
    await stopping;

    const turn = await db("turns").first("completed_at");
    expect(turn?.completed_at).not.toBeNull();
    await vi.waitFor(() =>
      expect(messages.some((message) => message.type === "response")).toBe(true),
    );
    expect(
      messages.some(
        (message) => message.type === "error" && message.message === "The agent is shutting down.",
      ),
    ).toBe(true);
  });

  it("replies with an error when a dream fails, rather than leaving the client waiting", async () => {
    // A lock path under a file can't be created, so the dream throws.
    server = new ChatSocketServer(
      socketPath,
      makeDeps({
        dreamLockfilePath: "/dev/null/dream.lock",
        operatorLogins: [userInfo().username],
      }),
    );
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const err = await sendAndWaitForResponse(socket, { type: "dream" }, messages, "error");

    expect(err.type === "error" && err.message).toMatch(/^Dream failed:/);
    socket.end();
  });

  it("refuses a dream from a login that isn't in [chat] operators", async () => {
    // The lock path would make a dream that ran fail with "Dream failed:";
    // a refusal never gets that far.
    server = new ChatSocketServer(
      socketPath,
      makeDeps({
        dreamLockfilePath: "/dev/null/dream.lock",
        operatorLogins: ["someone-else"],
      }),
    );
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const err = await sendAndWaitForResponse(socket, { type: "dream" }, messages, "error");

    expect(err.type === "error" && err.message).toMatch(/^Dreaming is operator-only/);
    socket.end();
  });

  it("refuses a dream from everyone when [chat] operators is unset", async () => {
    server = new ChatSocketServer(
      socketPath,
      makeDeps({ dreamLockfilePath: "/dev/null/dream.lock" }),
    );
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const err = await sendAndWaitForResponse(socket, { type: "dream" }, messages, "error");

    expect(err.type === "error" && err.message).toMatch(/^Dreaming is operator-only/);
    socket.end();
  });

  it("returns error for invalid JSON", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const err = await sendAndWaitForResponse(
      // Send raw invalid JSON by writing directly.
      socket,
      { notValid: true } as unknown as Record<string, unknown>,
      messages,
      "error",
    );

    // The server should handle unknown type gracefully.
    expect(err.type).toBe("error");
    socket.end();
  });

  it("returns error for empty message", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const err = await sendAndWaitForResponse(
      socket,
      { type: "chat", message: "   " },
      messages,
      "error",
    );

    expect(err.type).toBe("error");
    if (err.type === "error") {
      expect(err.message).toContain("empty");
    }

    socket.end();
  });

  it("/show_model returns the conversation's alias + resolved target (M26.6)", async () => {
    // Seed an active native conversation with a specific model alias
    // so the welcome picks it up and show_model has something to
    // resolve.
    const contactId = await seedSelfContact();
    const conv = await insertConversation(db, principalId, {
      title: "T",
      model_alias: "default",
      contact_id: contactId,
    });

    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const reply = await sendAndWaitForResponse(
      socket,
      { type: "show_model", conversation_id: conv },
      messages,
      "model_show",
    );

    expect(reply.type).toBe("model_show");
    if (reply.type === "model_show") {
      expect(reply.conversation_id).toBe(conv);
      expect(reply.alias).toBe("default");
      expect(reply.resolved).toBe("stub/stub-model");
    }

    socket.end();
  });

  it("persists turns in the database after chat", async () => {
    server = new ChatSocketServer(socketPath, makeDeps());
    await server.start();

    const { socket, messages } = await connectAndRead(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const response = await sendAndWaitForResponse(
      socket,
      { type: "chat", message: "Test persistence" },
      messages,
      "response",
    );

    // Verify the turn is in the DB.
    if (response.type === "response") {
      const turn = await db("turns").where("id", response.turn_id).first();
      expect(turn).toBeTruthy();
      expect(turn.completed_at).not.toBeNull();

      const blocks = JSON.parse(turn.assistant_blocks as string) as Array<{ type: string }>;
      expect(blocks).toHaveLength(1);
    }

    socket.end();
  });

  describe("history & conversation list (protocol v2)", () => {
    function completedTurn(
      convId: string,
      seq: number,
      question: string,
      answer: string,
    ): Promise<string> {
      return insertTurn(db, convId, seq, {
        trigger: JSON.stringify({ kind: "human", text: question }),
        assistant_blocks: JSON.stringify([{ type: "text", text: answer }]),
        completed_at: new Date(Date.now() + seq * 1000).toISOString(),
        model: "stub-model",
        provider_name: "stub",
      });
    }

    it("returns a conversation's history as oldest-first user/assistant records", async () => {
      const contactId = await seedSelfContact();
      const convId = await insertConversation(db, principalId, {
        title: "Chat",
        contact_id: contactId,
      });
      await completedTurn(convId, 1, "Q1", "A1");
      await completedTurn(convId, 2, "Q2", "A2");

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const page = await sendAndWaitForResponse(
        socket,
        { type: "history", conversation_id: convId },
        messages,
        "history_page",
      );

      expect(page.type).toBe("history_page");
      if (page.type === "history_page") {
        expect(page.conversation_id).toBe(convId);
        expect(page.has_more).toBe(false);
        expect(page.messages.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "user",
          "assistant",
        ]);
        expect(page.messages[0].content).toEqual([{ type: "text", text: "Q1" }]);
        expect(page.messages[1].content).toEqual([{ type: "text", text: "A1" }]);
        expect(page.messages[1].model).toBe("stub-model");
        expect(page.messages[1].provider).toBe("stub");
      }
      socket.end();
    });

    it("sends the switched-to conversation's locale with its history page", async () => {
      const contactId = await seedSelfContact();
      const frenchId = await insertConversation(db, principalId, {
        title: "French",
        contact_id: contactId,
        locale: "fr-FR",
      });
      const plainId = await insertConversation(db, principalId, {
        title: "Plain",
        contact_id: contactId,
      });
      await completedTurn(frenchId, 1, "Bonjour", "Salut");
      await completedTurn(plainId, 1, "Hello", "Hi");

      server = new ChatSocketServer(socketPath, makeDeps({ globalLocale: "en-US" }));
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);

      const frenchPage = await sendAndWaitForResponse(
        socket,
        { type: "history", conversation_id: frenchId },
        messages,
        "history_page",
      );
      expect(frenchPage.type).toBe("history_page");
      if (frenchPage.type === "history_page") {
        expect(frenchPage.locale).toBe("fr-FR");
        expect(frenchPage.locale_source).toBe("conversation");
      }

      const plainPage = await sendAndWaitForResponse(
        socket,
        { type: "history", conversation_id: plainId },
        messages,
        "history_page",
      );
      expect(plainPage.type).toBe("history_page");
      if (plainPage.type === "history_page") {
        expect(plainPage.conversation_id).toBe(plainId);
        expect(plainPage.locale).toBe("en-US");
        expect(plainPage.locale_source).toBe("global");
      }
      socket.end();
    });

    it("pages history newest-first via before_sequence", async () => {
      const contactId = await seedSelfContact();
      const convId = await insertConversation(db, principalId, { contact_id: contactId });
      for (let seq = 1; seq <= 4; seq++) await completedTurn(convId, seq, `Q${seq}`, `A${seq}`);

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);

      const page1 = await sendAndWaitForResponse(
        socket,
        { type: "history", conversation_id: convId, limit: 2 },
        messages,
        "history_page",
      );
      expect(page1.type).toBe("history_page");
      if (page1.type === "history_page") {
        // newest 2 turns (seq 3,4), oldest-first within the page
        expect(page1.has_more).toBe(true);
        expect(page1.oldest_sequence).toBe(3);
        expect(page1.messages[0].content).toEqual([{ type: "text", text: "Q3" }]);

        const page2 = await sendAndWaitForResponse(
          socket,
          { type: "history", conversation_id: convId, limit: 2, before_sequence: 3 },
          messages,
          "history_page",
        );
        if (page2.type === "history_page") {
          expect(page2.oldest_sequence).toBe(1);
          expect(page2.has_more).toBe(false);
          expect(page2.messages[0].content).toEqual([{ type: "text", text: "Q1" }]);
        }
      }
      socket.end();
    });

    it("excludes in-flight turns from history", async () => {
      const contactId = await seedSelfContact();
      const convId = await insertConversation(db, principalId, { contact_id: contactId });
      await completedTurn(convId, 1, "done", "reply");
      // sequence 2 left in-flight (completed_at null) — must not appear.
      await insertTurn(db, convId, 2, { trigger: '{"kind":"human","text":"inflight"}' });

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const page = await sendAndWaitForResponse(
        socket,
        { type: "history", conversation_id: convId },
        messages,
        "history_page",
      );
      if (page.type === "history_page") {
        expect(page.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
      }
      socket.end();
    });

    it("refuses history for a conversation belonging to another contact", async () => {
      await seedSelfContact();
      // Owned by the principal but tagged to a DIFFERENT contact (the pre-M38
      // collapse shape) — must not be readable from this contact's session.
      const otherConv = await insertConversation(db, principalId, {
        contact_id: "someone-else-contact",
      });
      await completedTurn(otherConv, 1, "secret", "secret reply");

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const err = await sendAndWaitForResponse(
        socket,
        { type: "history", conversation_id: otherConv },
        messages,
        "error",
      );
      expect(err.type).toBe("error");
      if (err.type === "error") expect(err.message).toBe("Conversation not found");
      socket.end();
    });

    it("lists only the caller's conversations, newest-first with turn counts", async () => {
      const contactId = await seedSelfContact();
      const older = await insertConversation(db, principalId, {
        title: "Older",
        contact_id: contactId,
        updated_at: new Date(Date.now() - 5000).toISOString(),
      });
      await insertConversation(db, principalId, {
        title: "Newer",
        contact_id: contactId,
        updated_at: new Date().toISOString(),
      });
      await insertConversation(db, principalId, {
        title: "Someone else",
        contact_id: "other-contact",
      });
      await completedTurn(older, 1, "q", "a");

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const list = await sendAndWaitForResponse(
        socket,
        { type: "conversations" },
        messages,
        "conversations_list",
      );
      expect(list.type).toBe("conversations_list");
      if (list.type === "conversations_list") {
        expect(list.conversations.map((conversation) => conversation.title)).toEqual([
          "Newer",
          "Older",
        ]);
        expect(
          list.conversations.find((conversation) => conversation.id === older)?.turn_count,
        ).toBe(1);
      }
      socket.end();
    });

    it("hides program iteration threads from the switcher by default", async () => {
      const contactId = await seedSelfContact();
      await insertConversation(db, principalId, {
        title: "Real conversation",
        contact_id: contactId,
        updated_at: new Date().toISOString(),
      });
      await insertConversation(db, principalId, {
        title: "morning-log-review (program)",
        contact_id: contactId,
        origin: "cron",
        metadata: JSON.stringify({ source: "program", ephemeral: true }),
        updated_at: new Date(Date.now() - 1000).toISOString(),
      });

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const list = await sendAndWaitForResponse(
        socket,
        { type: "conversations" },
        messages,
        "conversations_list",
      );
      if (list.type === "conversations_list") {
        expect(list.conversations.map((conversation) => conversation.title)).toEqual([
          "Real conversation",
        ]);
      }
      socket.end();
    });

    it("includes program iteration threads when show_program_conversations is on", async () => {
      const contactId = await seedSelfContact();
      await insertConversation(db, principalId, {
        title: "Real conversation",
        contact_id: contactId,
        updated_at: new Date().toISOString(),
      });
      await insertConversation(db, principalId, {
        title: "morning-log-review (program)",
        contact_id: contactId,
        origin: "cron",
        metadata: JSON.stringify({ source: "program", ephemeral: true }),
        updated_at: new Date(Date.now() - 1000).toISOString(),
      });

      server = new ChatSocketServer(socketPath, makeDeps({ showProgramConversations: true }));
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const list = await sendAndWaitForResponse(
        socket,
        { type: "conversations" },
        messages,
        "conversations_list",
      );
      if (list.type === "conversations_list") {
        expect(list.conversations.map((conversation) => conversation.title)).toEqual([
          "Real conversation",
          "morning-log-review (program)",
        ]);
      }
      socket.end();
    });

    it("lists the inner monologue only when show_monologue_conversations is on (M50)", async () => {
      const contactId = await seedSelfContact();
      await insertConversation(db, principalId, {
        title: "Real conversation",
        contact_id: contactId,
        updated_at: new Date().toISOString(),
      });
      await insertConversation(db, principalId, {
        title: "Inner monologue 2026-09-28",
        origin: "monologue",
        status: "finalized",
        updated_at: new Date(Date.now() - 1000).toISOString(),
      });

      for (const [flag, expected] of [
        [false, ["Real conversation"]],
        [true, ["Real conversation", "Inner monologue 2026-09-28"]],
      ] as const) {
        server = new ChatSocketServer(socketPath, makeDeps({ showMonologueConversations: flag }));
        await server.start();
        const { socket, messages } = await connectAndRead(socketPath);
        const list = await sendAndWaitForResponse(
          socket,
          { type: "conversations" },
          messages,
          "conversations_list",
        );
        expect(
          list.type === "conversations_list" &&
            list.conversations.map((conversation) => conversation.title),
        ).toEqual(expected);
        socket.end();
        await server.stop();
      }
    });

    it("lets a visible monologue be read but never written into (M50)", async () => {
      await seedSelfContact();
      const monologueId = await insertConversation(db, principalId, {
        title: "Inner monologue",
        origin: "monologue",
      });

      server = new ChatSocketServer(socketPath, makeDeps({ showMonologueConversations: true }));
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);

      const page = await sendAndWaitForResponse(
        socket,
        { type: "history", conversation_id: monologueId },
        messages,
        "history_page",
      );
      expect(page.type).toBe("history_page");

      const refusal = await sendAndWaitForResponse(
        socket,
        { type: "chat", message: "hello", conversation_id: monologueId },
        messages,
        "error",
      );
      expect(refusal.type === "error" && refusal.message).toContain("read-only");
      const turns = await db("turns").where("conversation_id", monologueId);
      expect(turns).toHaveLength(0);
      socket.end();
    });

    it("treats a hidden monologue as not found (M50)", async () => {
      await seedSelfContact();
      const monologueId = await insertConversation(db, principalId, { origin: "monologue" });

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const refusal = await sendAndWaitForResponse(
        socket,
        { type: "history", conversation_id: monologueId },
        messages,
        "error",
      );
      expect(refusal.type === "error" && refusal.message).toBe("Conversation not found");
      socket.end();
    });

    it("fills a full page of real conversations past interleaved program threads", async () => {
      const contactId = await seedSelfContact();
      // Interleave programs among real conversations so a naive limit+1 fetch
      // would return a short page; the over-fetch loop must still fill it.
      for (let index = 0; index < 6; index++) {
        await insertConversation(db, principalId, {
          title: `Real ${index}`,
          contact_id: contactId,
          updated_at: new Date(Date.now() - index * 2000).toISOString(),
        });
        await insertConversation(db, principalId, {
          title: `prog-${index} (program)`,
          contact_id: contactId,
          origin: "cron",
          metadata: JSON.stringify({ source: "program", ephemeral: true }),
          updated_at: new Date(Date.now() - index * 2000 - 1000).toISOString(),
        });
      }

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const page1 = await sendAndWaitForResponse(
        socket,
        { type: "conversations", limit: 3 },
        messages,
        "conversations_list",
      );
      if (page1.type === "conversations_list") {
        expect(page1.conversations.map((conversation) => conversation.title)).toEqual([
          "Real 0",
          "Real 1",
          "Real 2",
        ]);
        expect(page1.has_more).toBe(true);
      }
      socket.end();
    });

    it("pages the conversation list via limit / before_updated_at", async () => {
      const contactId = await seedSelfContact();
      await insertConversation(db, principalId, {
        title: "C1",
        contact_id: contactId,
        updated_at: new Date(Date.now() - 3000).toISOString(),
      });
      await insertConversation(db, principalId, {
        title: "C2",
        contact_id: contactId,
        updated_at: new Date().toISOString(),
      });

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      const page1 = await sendAndWaitForResponse(
        socket,
        { type: "conversations", limit: 1 },
        messages,
        "conversations_list",
      );
      if (page1.type === "conversations_list") {
        expect(page1.conversations).toHaveLength(1);
        expect(page1.conversations[0].title).toBe("C2");
        expect(page1.has_more).toBe(true);
      }
      socket.end();
    });
  });

  describe("conversation ownership", () => {
    async function seedOtherUsersConversation(): Promise<string> {
      const otherPrincipalId = await insertPrincipal(db, { display_name: "Other User" });
      const otherContact = await ensureSelfContact(db, {
        id: otherPrincipalId,
        display_name: "Other User",
      });
      return insertConversation(db, otherPrincipalId, {
        title: "Other user's thread",
        model_alias: "default",
        contact_id: otherContact.id,
      });
    }

    async function expectRefused(msg: Record<string, unknown>): Promise<void> {
      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const err = await sendAndWaitForResponse(socket, msg, messages, "error");
      expect(err.type).toBe("error");
      if (err.type === "error") expect(err.message).toBe("Conversation not found");
      socket.end();
    }

    it("refuses to post a chat message into another user's conversation", async () => {
      await seedSelfContact();
      const otherConv = await seedOtherUsersConversation();

      await expectRefused({ type: "chat", message: "hello", conversation_id: otherConv });

      const turns = await db("turns").where("conversation_id", otherConv);
      expect(turns).toHaveLength(0);
    });

    it("refuses to post into a conversation under the caller's principal but another contact", async () => {
      await seedSelfContact();
      // The pre-M38 collapse shape: owned by this principal, tagged to someone else.
      const collapsedConv = await insertConversation(db, principalId, {
        contact_id: "someone-else-contact",
      });

      await expectRefused({ type: "chat", message: "hello", conversation_id: collapsedConv });

      const turns = await db("turns").where("conversation_id", collapsedConv);
      expect(turns).toHaveLength(0);
    });

    it("refuses to change the model on another user's conversation", async () => {
      await seedSelfContact();
      const otherConv = await seedOtherUsersConversation();

      await expectRefused({ type: "set_model", model: "stub/other", conversation_id: otherConv });

      const row = await db("conversations").where("id", otherConv).first("model_alias");
      expect(row.model_alias).toBe("default");
    });

    it("refuses to rename another user's conversation", async () => {
      await seedSelfContact();
      const otherConv = await seedOtherUsersConversation();

      await expectRefused({ type: "rename", title: "Hijacked", conversation_id: otherConv });

      const row = await db("conversations").where("id", otherConv).first("title");
      expect(row.title).toBe("Other user's thread");
    });

    it.each(["info", "show_model", "park", "finalize", "history"])(
      "refuses %s for another user's conversation",
      async (type) => {
        await seedSelfContact();
        const otherConv = await seedOtherUsersConversation();
        await expectRefused({ type, conversation_id: otherConv });
      },
    );

    it("refuses a conversation id that doesn't exist with the same error", async () => {
      await seedSelfContact();
      await expectRefused({ type: "info", conversation_id: "no-such-conversation" });
    });

    it("refuses a non-string conversation id before the ownership gate", async () => {
      await seedSelfContact();
      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const msg = { type: "info", conversation_id: 42 };
      const err = await sendAndWaitForResponse(socket, msg, messages, "error");
      if (err.type === "error") expect(err.message).toBe("info: conversation_id must be a string");
      socket.end();
    });

    it("still lets the owner post into their own conversation by id", async () => {
      const contactId = await seedSelfContact();
      const ownConv = await insertConversation(db, principalId, { contact_id: contactId });

      server = new ChatSocketServer(socketPath, makeDeps());
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const response = await sendAndWaitForResponse(
        socket,
        { type: "chat", message: "hello", conversation_id: ownConv },
        messages,
        "response",
      );
      expect(response.type).toBe("response");
      if (response.type === "response") expect(response.conversation_id).toBe(ownConv);
      socket.end();
    });
  });

  describe("new: reply at once, fold in the background", () => {
    async function seedConversation(origin: string, updatedAt: string): Promise<string> {
      const contactId = await seedSelfContact();
      const conversationId = await insertConversation(db, principalId, {
        title: `From ${origin}`,
        contact_id: contactId,
        origin,
        updated_at: updatedAt,
      });
      await insertTurn(db, conversationId, 1, { completed_at: updatedAt });
      return conversationId;
    }

    async function connect(): Promise<{ socket: Socket; messages: ServerMessage[] }> {
      server = new ChatSocketServer(
        socketPath,
        makeDeps({ aliases: { default: "stub/stub-model", fast: "stub/stub-model" } }),
      );
      await server.start();
      const connection = await connectAndRead(socketPath);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return connection;
    }

    /** Wait until the conversation's tail has been folded, or give up. */
    async function waitForFold(conversationId: string): Promise<boolean> {
      const deadline = Date.now() + 3000;
      let isFolded = !(await hasUnconsolidatedTurns(db, "standard-2026-04", conversationId));
      while (!isFolded && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        isFolded = !(await hasUnconsolidatedTurns(db, "standard-2026-04", conversationId));
      }
      return isFolded;
    }

    it("replies before folding, then folds the previous socket conversation and leaves it open", async () => {
      const previous = await seedConversation("socket", new Date().toISOString());
      const { socket, messages } = await connect();
      const startLen = messages.length;

      await sendAndWaitForResponse(socket, { type: "new" }, messages, "new_conversation");

      expect(messages[startLen]?.type).toBe("new_conversation");
      expect(await waitForFold(previous)).toBe(true);
      const row = await db("conversations").where("id", previous).first("status");
      expect(row.status).toBe("active");
      socket.end();
    });

    it("folds the conversation named in conversation_id, not the most recent one", async () => {
      const named = await seedConversation("socket", "2026-11-20T10:00:00.000Z");
      const mostRecent = await seedConversation("socket", new Date().toISOString());
      const { socket, messages } = await connect();

      await sendAndWaitForResponse(
        socket,
        { type: "new", conversation_id: named },
        messages,
        "new_conversation",
      );

      expect(await waitForFold(named)).toBe(true);
      expect(await hasUnconsolidatedTurns(db, "standard-2026-04", mostRecent)).toBe(true);
      socket.end();
    });

    it("never folds a conversation from another surface when no id is given", async () => {
      const whatsapp = await seedConversation("whatsapp", new Date().toISOString());
      const { socket, messages } = await connect();

      await sendAndWaitForResponse(socket, { type: "new" }, messages, "new_conversation");
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(await hasUnconsolidatedTurns(db, "standard-2026-04", whatsapp)).toBe(true);
      socket.end();
    });
  });

  describe("finalize (M51)", () => {
    async function seedOwnConversation(completedTurns: number): Promise<string> {
      const contactId = await seedSelfContact();
      const conversationId = await insertConversation(db, principalId, {
        title: "Robin startup",
        contact_id: contactId,
      });
      for (let seq = 1; seq <= completedTurns; seq++) {
        await insertTurn(db, conversationId, seq, { completed_at: new Date().toISOString() });
      }
      return conversationId;
    }

    async function connect(): Promise<{ socket: Socket; messages: ServerMessage[] }> {
      // The fold goes through the consolidation alias, `fast`.
      server = new ChatSocketServer(
        socketPath,
        makeDeps({ aliases: { default: "stub/stub-model", fast: "stub/stub-model" } }),
      );
      await server.start();
      const connection = await connectAndRead(socketPath);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return connection;
    }

    it("folds the tail into memory by default, sending finalizing first", async () => {
      const conversationId = await seedOwnConversation(2);
      const { socket, messages } = await connect();
      const startLen = messages.length;

      const reply = await sendAndWaitForResponse(
        socket,
        { type: "finalize", conversation_id: conversationId },
        messages,
        "conversation_finalized",
      );

      expect(reply).toEqual({
        type: "conversation_finalized",
        conversation_id: conversationId,
        conversation_title: "Robin startup",
        memory: "fold",
        turns_folded: 2,
        turns_discarded: 0,
      });
      const types = messages.slice(startLen).map((message) => message.type);
      expect(types).toEqual(["finalizing", "conversation_finalized"]);
      const row = await db("conversations").where("id", conversationId).first("status");
      expect(row.status).toBe("finalized");
      socket.end();
    });

    it("discards the tail with memory: discard, with no finalizing message", async () => {
      const conversationId = await seedOwnConversation(3);
      const { socket, messages } = await connect();
      const startLen = messages.length;

      const reply = await sendAndWaitForResponse(
        socket,
        { type: "finalize", conversation_id: conversationId, memory: "discard" },
        messages,
        "conversation_finalized",
      );

      expect(reply).toMatchObject({ memory: "discard", turns_folded: 0, turns_discarded: 3 });
      const types = messages.slice(startLen).map((message) => message.type);
      expect(types).toEqual(["conversation_finalized"]);
      const row = await db("conversations").where("id", conversationId).first("status");
      expect(row.status).toBe("finalized");
      socket.end();
    });

    it("refuses finalize without a conversation_id", async () => {
      await seedSelfContact();
      const { socket, messages } = await connect();

      const err = await sendAndWaitForResponse(socket, { type: "finalize" }, messages, "error");

      if (err.type === "error") expect(err.message).toBe("finalize needs a conversation_id");
      socket.end();
    });

    it("refuses an unknown memory value and leaves the conversation open", async () => {
      const conversationId = await seedOwnConversation(1);
      const { socket, messages } = await connect();

      const err = await sendAndWaitForResponse(
        socket,
        { type: "finalize", conversation_id: conversationId, memory: "forget" },
        messages,
        "error",
      );

      if (err.type === "error") expect(err.message).toMatch(/memory must be/);
      const row = await db("conversations").where("id", conversationId).first("status");
      expect(row.status).toBe("active");
      socket.end();
    });
  });

  describe("progress messages", () => {
    /** Narrates and calls `echo` once, then answers. */
    class ToolCallingProvider extends ModelProvider {
      readonly name = "stub";
      readonly capabilities: ProviderCapabilities = {
        streaming: false,
        cacheControl: false,
        nativeTools: false,
      };
      private calls = 0;

      async send(unusedRequest: CanonicalRequest): Promise<CanonicalResponse> {
        this.calls += 1;
        if (this.calls === 1) {
          return {
            content: [
              { type: "text", text: "Let me check." },
              { type: "tool_use", id: "tu_1", name: "echo", input: { body: "x".repeat(500) } },
            ],
            stopReason: "tool_use",
            usage: { inputTokens: 10, outputTokens: 5 },
            model: "stub-model",
            provider: "stub",
          };
        }
        return {
          content: [{ type: "text", text: "Done." }],
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5 },
          model: "stub-model",
          provider: "stub",
        };
      }
    }

    function makeEchoRegistry(): ToolRegistry {
      const echo: Tool = {
        name: "echo",
        description: "test tool",
        input_schema: { type: "object", additionalProperties: true },
        category: "introspection",
        capability_tags: [],
        required_scopes: [],
        available_in: ["always"],
        timeout_seconds: 5,
        cost_hint: "cheap",
        dev_only: false,
        mcp_exposable: true,
        toCanonicalSchema() {
          return {
            name: this.name,
            description: this.description,
            input_schema: this.input_schema,
          };
        },
        async handler() {
          return { success: true, content: "echoed" };
        },
      };
      const registry = new ToolRegistry("test");
      registry.register(echo);
      return registry;
    }

    async function chatWithTools(msg: Record<string, unknown>): Promise<ServerMessage[]> {
      clearProviders();
      registerProvider(new ToolCallingProvider());
      server = new ChatSocketServer(
        socketPath,
        makeDeps({
          toolRegistry: makeEchoRegistry(),
          // Offered in the request, so the dispatcher may run it.
          getEnabledTools: () => [
            { name: "echo", description: "echo", input_schema: { type: "object" } },
          ],
        }),
      );
      await server.start();
      const { socket, messages } = await connectAndRead(socketPath);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const startLen = messages.length;
      await sendAndWaitForResponse(socket, msg, messages, "response");
      socket.end();
      return messages.slice(startLen);
    }

    it("sends narration and tool start/end as progress before the response when asked", async () => {
      const received = await chatWithTools({ type: "chat", message: "go", progress: true });

      const types = received.map((message) =>
        message.type === "progress" ? `progress:${message.kind}` : message.type,
      );
      expect(types).toEqual([
        "progress:assistant_text",
        "progress:tool_start",
        "progress:tool_end",
        "response",
      ]);

      const response = received[3];
      if (response.type !== "response") throw new Error("expected response last");
      for (const progress of received.slice(0, 3)) {
        if (progress.type !== "progress") throw new Error("expected progress");
        expect(progress.conversation_id).toBe(response.conversation_id);
        expect(progress.turn_id).toBe(response.turn_id);
        expect(progress.round).toBe(1);
      }

      const [text, start, end] = received;
      if (text.type === "progress" && text.kind === "assistant_text") {
        expect(text.text).toBe("Let me check.");
      }
      if (start.type === "progress" && start.kind === "tool_start") {
        expect(start.tool_name).toBe("echo");
        expect(start.tool_use_id).toBe("tu_1");
        // 500-char input is clipped to a short preview.
        expect(start.input_summary.startsWith('{"body":"xxx')).toBe(true);
        expect(start.input_summary.length).toBeLessThan(250);
        expect(start.input_summary.endsWith("…")).toBe(true);
      }
      if (end.type === "progress" && end.kind === "tool_end") {
        expect(end.is_error).toBe(false);
        expect(end.elapsed_ms).toBeGreaterThanOrEqual(0);
      }
    });

    it("sends no progress messages when the chat did not opt in", async () => {
      const received = await chatWithTools({ type: "chat", message: "go" });
      expect(received.map((message) => message.type)).toEqual(["response"]);
    });
  });
});
