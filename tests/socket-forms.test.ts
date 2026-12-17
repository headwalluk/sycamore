import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureSelfContact } from "../src/contacts/self-contact.js";
import { buildAgentProfile } from "../src/profile/index.js";
import { clearProviders, ModelProvider, registerProvider } from "../src/providers/base.js";
import type { ProviderCapabilities } from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse } from "../src/providers/types.js";
import { InMemorySecretsBackend } from "../src/secrets/in-memory-backend.js";
import { ChatSocketServer, type ChatSocketDeps } from "../src/socket/server.js";
import type { ServerMessage } from "../src/socket/types.js";
import type { SecretsBackend } from "../src/secrets/backend.js";
import { createFormOpenTool, FORM_OPEN_TOOL } from "../src/tools/form-open/tool.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { resetDefaultHelperScanCacheForTests } from "../src/helpers/cache.js";
import { createTestDb, insertConversation, insertPrincipal } from "./helpers/db.js";

const FAKE_KEY = "fake-gemini-key-0123456789";

const ASK_FORM = {
  title: "Gemini access",
  purpose: "So I can make images for your posts.",
  schema: {
    type: "object",
    properties: {
      gemini_api_key: { type: "string", format: "secret", title: "Gemini API key" },
      project_name: { type: "string", title: "Project name" },
    },
    required: ["gemini_api_key"],
  },
};

/** Opens a form when asked to, and otherwise just answers; records every request. */
class FormProvider extends ModelProvider {
  readonly name = "stub";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  readonly requests: CanonicalRequest[] = [];

  async send(request: CanonicalRequest): Promise<CanonicalResponse> {
    this.requests.push(request);
    const last = request.messages[request.messages.length - 1];
    const lastText =
      typeof last?.content === "string"
        ? last.content
        : (last?.content.map((block) => (block.type === "text" ? block.text : "")).join("\n") ??
          "");
    const isToolResultRound =
      last !== undefined &&
      typeof last.content !== "string" &&
      last.content.some((block) => block.type === "tool_result");
    const reply = (text: string): CanonicalResponse => ({
      content: [{ type: "text", text }],
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      model: "stub-model",
      provider: "stub",
    });
    let response: CanonicalResponse;
    if (isToolResultRound) {
      response = reply("I've opened a form for the key.");
    } else if (lastText.includes("set up Gemini")) {
      response = {
        content: [
          { type: "tool_use", id: "tu_1", name: FORM_OPEN_TOOL, input: { definition: ASK_FORM } },
        ],
        stopReason: "tool_use",
        usage: { inputTokens: 10, outputTokens: 5 },
        model: "stub-model",
        provider: "stub",
      };
    } else {
      response = reply("Thanks, noted.");
    }
    return response;
  }
}

function uniqueSocketPath(): string {
  return join(tmpdir(), `sycamore-forms-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
}

function connect(socketPath: string): Promise<{ socket: Socket; messages: ServerMessage[] }> {
  return new Promise((resolvePromise, reject) => {
    const messages: ServerMessage[] = [];
    let buffer = "";
    const socket = createConnection(socketPath, () => resolvePromise({ socket, messages }));
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) messages.push(JSON.parse(line) as ServerMessage);
        index = buffer.indexOf("\n");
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
  let found: ServerMessage | undefined;
  for (let tries = 0; tries < 300 && found === undefined; tries++) {
    found = messages.slice(fromIndex).find((message) => message.type === type);
    if (found === undefined) await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  if (found === undefined) throw new Error(`no ${type} message arrived`);
  return found;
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

describe("input forms over the chat socket", () => {
  let db: Knex;
  let principalId: string;
  let conversationId: string;
  let socketPath: string;
  let server: ChatSocketServer | undefined;
  let root: string;
  let provider: FormProvider;
  let secrets: InMemorySecretsBackend;

  function makeDeps(sweepIntervalMs?: number): ChatSocketDeps {
    const registry = new ToolRegistry("test");
    const helpersRoot = join(root, "helpers");
    registry.registerAlwaysEnabled(
      createFormOpenTool({ expiryMinutes: 60, helpersRoot, hasSecretStore: true }),
    );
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
      helpersRoot,
      agentProfile: buildAgentProfile(
        "wren",
        { displayName: "Wren", tagline: undefined, accentColor: undefined },
        null,
        undefined,
        undefined,
        { expiry_minutes: 60 },
      ),
      forms: {
        expiryMinutes: 60,
        secretsBackend: secrets,
        helpersRoot,
        ...(sweepIntervalMs !== undefined && { sweepIntervalMs }),
      },
    };
  }

  /** Connect, wait for welcome, and (unless told not to) say hello and wait for the ack. */
  async function joinServer(hello = true): Promise<{ socket: Socket; messages: ServerMessage[] }> {
    const connection = await connect(socketPath);
    await waitFor(connection.messages, "welcome", 0);
    if (hello) {
      await send(
        connection.socket,
        connection.messages,
        { type: "client_hello", capabilities: ["forms"] },
        "client_hello_ack",
      );
    }
    return connection;
  }

  async function start(
    options: { hello?: boolean; sweepIntervalMs?: number; secretsBackend?: SecretsBackend } = {},
  ): Promise<{ socket: Socket; messages: ServerMessage[] }> {
    const deps = makeDeps(options.sweepIntervalMs);
    if (options.secretsBackend !== undefined && deps.forms !== undefined) {
      deps.forms.secretsBackend = options.secretsBackend;
    }
    server = new ChatSocketServer(socketPath, deps);
    await server.start();
    return joinServer(options.hello !== false);
  }

  /** Write a wordpress-content helper with a two-secret credentials form. */
  function writeWordPressHelper(): void {
    const helperDir = join(root, "helpers", "wordpress-content");
    mkdirSync(join(helperDir, "forms"), { recursive: true });
    writeFileSync(
      join(helperDir, "README.md"),
      "---\ndescription: Publish posts\nsecrets:\n  - WP_USER\n  - WP_PASS\n---\n",
    );
    writeFileSync(
      join(helperDir, "forms", "credentials.json"),
      JSON.stringify({
        title: "WordPress access for {site}",
        purpose: "So I can publish.",
        params: { site: { title: "Site" } },
        schema: {
          type: "object",
          properties: {
            "{site}_wp_user": {
              type: "string",
              format: "secret",
              title: "User",
              "x-sycamore-env": "WP_USER",
            },
            "{site}_wp_app_password": {
              type: "string",
              format: "secret",
              title: "Application password",
              "x-sycamore-env": "WP_PASS",
            },
          },
        },
      }),
    );
  }

  async function setup(
    socket: Socket,
    messages: ServerMessage[],
    extra: Record<string, unknown> = {},
  ): Promise<Extract<ServerMessage, { type: "form" }>> {
    const form = await send(
      socket,
      messages,
      {
        type: "form_request",
        conversation_id: conversationId,
        helper: "wordpress-content",
        params: { site: "larkspur" },
        ...extra,
      },
      "form",
    );
    if (form.type !== "form") throw new Error("expected a form");
    return form;
  }

  async function openFormByChat(
    socket: Socket,
    messages: ServerMessage[],
  ): Promise<Extract<ServerMessage, { type: "form" }>> {
    const fromIndex = messages.length;
    socket.write(
      JSON.stringify({
        type: "chat",
        conversation_id: conversationId,
        message: "Please set up Gemini",
      }) + "\n",
    );
    await waitFor(messages, "response", fromIndex);
    const form = await waitFor(messages, "form", fromIndex);
    if (form.type !== "form") throw new Error("expected a form");
    return form;
  }

  beforeEach(async () => {
    resetDefaultHelperScanCacheForTests();
    db = await createTestDb();
    principalId = await insertPrincipal(db, { display_name: "Paul" });
    const contact = await ensureSelfContact(db, { id: principalId, display_name: "Paul" });
    conversationId = await insertConversation(db, principalId, {
      origin: "socket",
      contact_id: contact.id,
      title: "Blog images",
    });
    socketPath = uniqueSocketPath();
    root = mkdtempSync(join(tmpdir(), "sycamore-socket-forms-"));
    mkdirSync(join(root, "helpers"));
    secrets = new InMemorySecretsBackend();
    clearProviders();
    provider = new FormProvider();
    registerProvider(provider);
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    clearProviders();
    await db.destroy();
    rmSync(root, { recursive: true, force: true });
  });

  it("advertises the forms capability and expiry in welcome", async () => {
    const { messages } = await start();

    const welcome = messages[0];
    expect(welcome?.type === "welcome" && welcome.agent.capabilities).toContain("forms");
    expect(welcome?.type === "welcome" && welcome.agent.forms).toEqual({ expiry_minutes: 60 });
  });

  it("shows the form after the turn's reply, with the daemon's own lines", async () => {
    const { socket, messages } = await start();

    const form = await openFormByChat(socket, messages);

    const responseIndex = messages.findIndex((message) => message.type === "response");
    const formIndex = messages.findIndex((message) => message.type === "form");
    expect(formIndex).toBeGreaterThan(responseIndex);
    expect(form.asked_by).toEqual({ agent_name: "Wren", conversation_title: "Blog images" });
    expect(form.destinations).toEqual({
      gemini_api_key: "Saved as the secret gemini_api_key. Wren can't read it.",
      project_name: "Wren will see this answer.",
    });
    expect(form.definition.title).toBe("Gemini access");
  });

  it("saves the secret, records only its name, and starts a result turn the agent can read", async () => {
    const { socket, messages } = await start();
    const form = await openFormByChat(socket, messages);
    const fromIndex = messages.length;

    const status = await send(
      socket,
      messages,
      {
        type: "form_submit",
        conversation_id: conversationId,
        form_id: form.form_id,
        result: "ok",
        values: { gemini_api_key: `${FAKE_KEY}\n`, project_name: "Larkspur" },
      },
      "form_status",
    );
    await waitFor(messages, "response", fromIndex);

    expect(status).toMatchObject({ status: "submitted", form_id: form.form_id, turn: true });
    expect((await secrets.get("gemini_api_key"))?.value).toBe(FAKE_KEY);
    expect((await secrets.get("gemini_api_key"))?.label).toBe("Gemini API key");
    const lastRequest = provider.requests[provider.requests.length - 1];
    const sent = JSON.stringify(lastRequest?.messages);
    expect(sent).toContain('Submitted the form \\"Gemini access\\".');
    expect(sent).toContain("Project name (project_name): Larkspur");
    expect(sent).toContain("- gemini_api_key");
    const everything = JSON.stringify([await db("turns").select(), await db("forms").select()]);
    expect(everything).not.toContain(FAKE_KEY);
  });

  it("reports invalid values per field and keeps the form open", async () => {
    const { socket, messages } = await start();
    const form = await openFormByChat(socket, messages);

    const status = await send(
      socket,
      messages,
      {
        type: "form_submit",
        conversation_id: conversationId,
        form_id: form.form_id,
        result: "ok",
        values: { project_name: "Larkspur" },
      },
      "form_status",
    );

    expect(status).toMatchObject({ status: "invalid", errors: { gemini_api_key: "is required" } });
    const row = await db("forms").where("id", form.form_id).first("status");
    expect(row.status).toBe("pending");
  });

  it("answers a second submission with already_answered", async () => {
    const { socket, messages } = await start();
    const form = await openFormByChat(socket, messages);
    const cancel = {
      type: "form_submit",
      conversation_id: conversationId,
      form_id: form.form_id,
      result: "cancelled",
    };
    await send(socket, messages, cancel, "form_status");
    await waitFor(messages, "response", messages.length - 1);

    const again = await send(socket, messages, cancel, "form_status");

    expect(again).toMatchObject({ status: "already_answered" });
    expect(await secrets.list()).toEqual([]);
  });

  it("doesn't offer form_open to a client that didn't say it can show forms", async () => {
    const { socket, messages } = await start({ hello: false });

    await send(
      socket,
      messages,
      { type: "chat", conversation_id: conversationId, message: "Please set up Gemini" },
      "response",
    );

    const toolNames = provider.requests[0]?.tools?.map((tool) => tool.name) ?? [];
    expect(toolNames).not.toContain(FORM_OPEN_TOOL);
    expect(await db("forms").select()).toEqual([]);
  });

  it("opens a helper's form for /setup, with its params filled, and lists it in history", async () => {
    writeWordPressHelper();
    await secrets.set("larkspur_wp_user", "existing-user-name", "");
    const { socket, messages } = await start();

    const form = await setup(socket, messages, { request_id: "setup-1" });
    const history = await send(
      socket,
      messages,
      { type: "history", conversation_id: conversationId },
      "history_page",
    );

    expect(form.request_id).toBe("setup-1");
    expect(Object.keys(form.definition.schema.properties)).toEqual([
      "larkspur_wp_user",
      "larkspur_wp_app_password",
    ]);
    expect(form.asked_by.helper).toBe("wordpress-content");
    expect(form.destinations.larkspur_wp_user).toBe(
      "Replaces the existing secret larkspur_wp_user. Wren can't read it.",
    );
    expect(
      history.type === "history_page" && history.pending_forms?.map((entry) => entry.form_id),
    ).toEqual([form.form_id]);
  });

  it("tells the client a shown form expired, and tells the agent on its next turn", async () => {
    const { socket, messages } = await start({ sweepIntervalMs: 20 });
    const form = await openFormByChat(socket, messages);
    await db("forms").where("id", form.form_id).update({ expires_at: "2000-01-01T00:00:00.000Z" });

    const expired = await waitFor(messages, "form_status", 0);
    await send(
      socket,
      messages,
      { type: "chat", conversation_id: conversationId, message: "Hello again" },
      "response",
    );

    expect(expired).toMatchObject({ status: "expired", form_id: form.form_id, turn: false });
    const sent = JSON.stringify(provider.requests[provider.requests.length - 1]?.messages);
    expect(sent).toContain('Form \\"Gemini access\\"');
    expect(sent).toContain("expired unanswered");
  });
  it("acknowledges client_hello with the accepted capabilities and every waiting form", async () => {
    writeWordPressHelper();
    const first = await start();
    const form = await setup(first.socket, first.messages);

    const second = await connect(socketPath);
    await waitFor(second.messages, "welcome", 0);
    const ack = await send(
      second.socket,
      second.messages,
      { type: "client_hello", capabilities: ["forms", "telepathy"] },
      "client_hello_ack",
    );

    expect(ack).toEqual({
      type: "client_hello_ack",
      capabilities: ["forms"],
      pending_forms: [
        {
          form_id: form.form_id,
          conversation_id: conversationId,
          conversation_title: "Blog images",
          title: "WordPress access for larkspur",
          expires_at: form.expires_at,
        },
      ],
    });
  });

  it("echoes a form_request's request_id on its refusal", async () => {
    const { socket, messages } = await start();

    const refusal = await send(
      socket,
      messages,
      {
        type: "form_request",
        conversation_id: conversationId,
        helper: "no-such-helper",
        request_id: "setup-2",
      },
      "error",
    );

    expect(refusal).toEqual({
      type: "error",
      message: "There's no no-such-helper helper.",
      request_id: "setup-2",
    });
  });

  it("sends a form to every forms connection of the contact, and tells the others when it closes", async () => {
    const first = await start();
    const second = await joinServer();
    const formForSecond = waitFor(second.messages, "form", 0);

    const form = await openFormByChat(first.socket, first.messages);
    expect((await formForSecond).type === "form" && (await formForSecond)).toMatchObject({
      form_id: form.form_id,
    });

    const closedOnSecond = waitFor(second.messages, "form_status", 0);
    await send(
      first.socket,
      first.messages,
      {
        type: "form_submit",
        conversation_id: conversationId,
        form_id: form.form_id,
        result: "ok",
        values: { gemini_api_key: FAKE_KEY },
      },
      "form_status",
    );

    expect(await closedOnSecond).toMatchObject({
      form_id: form.form_id,
      status: "submitted",
      turn: false,
    });
  });

  it("starts no turn when the person cancels a form they opened with /setup", async () => {
    writeWordPressHelper();
    const { socket, messages } = await start();
    const form = await setup(socket, messages);

    const status = await send(
      socket,
      messages,
      {
        type: "form_submit",
        conversation_id: conversationId,
        form_id: form.form_id,
        result: "cancelled",
      },
      "form_status",
    );
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));

    expect(status).toMatchObject({ status: "cancelled", turn: false });
    expect(provider.requests).toEqual([]);
    const row = await db("forms").where("id", form.form_id).first("status", "opened_by");
    expect(row).toEqual({ status: "cancelled", opened_by: "person" });
  });

  it("stores none of a form's secrets when the save fails, and keeps the form open", async () => {
    writeWordPressHelper();
    const store = new InMemorySecretsBackend();
    await store.set("larkspur_wp_user", "old-user-name", "User");
    const statusesDuringSave: string[] = [];
    const failing: SecretsBackend = {
      get: (name) => store.get(name),
      list: () => store.list(),
      delete: (name) => store.delete(name),
      set: (name, value, label) => store.set(name, value, label),
      setMany: async () => {
        const row = await db("forms").first("status");
        statusesDuringSave.push(row.status);
        throw new Error("disk full");
      },
    };
    const { socket, messages } = await start({ secretsBackend: failing });
    const form = await setup(socket, messages);

    const status = await send(
      socket,
      messages,
      {
        type: "form_submit",
        conversation_id: conversationId,
        form_id: form.form_id,
        result: "ok",
        values: { larkspur_wp_user: "new-user-name", larkspur_wp_app_password: FAKE_KEY },
      },
      "form_status",
    );

    expect(status).toMatchObject({
      status: "invalid",
      turn: false,
      errors: {
        larkspur_wp_user: "couldn't be saved; see the daemon's log",
        larkspur_wp_app_password: "couldn't be saved; see the daemon's log",
      },
    });
    expect((await store.get("larkspur_wp_user"))?.value).toBe("old-user-name");
    expect(statusesDuringSave).toEqual(["saving"]);
    const row = await db("forms").where("id", form.form_id).first("status");
    expect(row.status).toBe("pending");
  });

  it("opens only one form when two are requested in a conversation at once", async () => {
    writeWordPressHelper();
    const { socket, messages } = await start();
    const request =
      JSON.stringify({
        type: "form_request",
        conversation_id: conversationId,
        helper: "wordpress-content",
        params: { site: "larkspur" },
      }) + "\n";
    const fromIndex = messages.length;

    socket.write(request + request);
    await waitFor(messages, "form", fromIndex);
    const refusal = await waitFor(messages, "error", fromIndex);

    expect(refusal).toMatchObject({ message: expect.stringContaining("already waiting") });
    expect(await db("forms").select("id")).toHaveLength(1);
  });
});
