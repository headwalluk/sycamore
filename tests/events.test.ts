import { describe, it, expect, beforeEach } from "vitest";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import type { Knex } from "knex";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/http/server.js";
import { eventsRoute } from "../src/http/routes/events.js";
import { createTestDb, insertPrincipal, insertConversation } from "./helpers/db.js";

// ── Key generation helper ────────────────────────────────────────

const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_LEN = 64;

function createTestKey(): { plaintext: string; keyId: string; keyHash: string } {
  const prefix = "syc_dev_";
  const raw = randomBytes(32).toString("base64url");
  const plaintext = `${prefix}${raw}`;
  const keyId = `${prefix}${raw.slice(0, 12)}`;

  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(plaintext, salt, SCRYPT_KEY_LEN);
  const keyHash = `scrypt:${salt.toString("hex")}:${derived.toString("hex")}`;

  return { plaintext, keyId, keyHash };
}

async function insertApiKey(
  db: Knex,
  principalId: string,
  key: { keyId: string; keyHash: string },
  scopes: string[] = ["events.post"],
): Promise<void> {
  await db("api_keys").insert({
    id: randomUUID(),
    principal_id: principalId,
    key_id: key.keyId,
    key_hash: key.keyHash,
    scopes: JSON.stringify(scopes),
    label: "test key",
    created_at: new Date().toISOString(),
    metadata: "{}",
  });
}

// ── Tests ────────────────────────────────────────────────────────

describe("POST /events", () => {
  let db: Knex;
  let principalId: string;
  let server: FastifyInstance;
  let key: ReturnType<typeof createTestKey>;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db, { display_name: "Events Tester" });
    key = createTestKey();
    await insertApiKey(db, principalId, key);

    server = await buildServer([eventsRoute({ db })]);
  });

  function post(body: Record<string, unknown>, token?: string) {
    return server.inject({
      method: "POST",
      url: "/events",
      headers: {
        "content-type": "application/json",
        ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      },
      payload: JSON.stringify(body),
    });
  }

  // ── Successful ingestion ─────────────────────────────────────

  it("accepts a valid event and returns 202 with trigger_id", async () => {
    const response = await post(
      { kind: "cpu_alert", source: "web5", metadata: { cpu_percent: 98 } },
      key.plaintext,
    );

    expect(response.statusCode).toBe(202);
    const body = response.json() as { trigger_id: string; status: string };
    expect(body.status).toBe("queued");
    expect(body.trigger_id).toBeTruthy();

    // Verify it landed in the trigger_queue.
    const row = await db("trigger_queue").where("id", body.trigger_id).first();
    expect(row).toBeTruthy();
    expect(row.kind).toBe("event");
    expect(row.status).toBe("pending");

    const payload = JSON.parse(row.payload as string) as Record<string, unknown>;
    expect(payload.eventKind).toBe("cpu_alert");
    expect(payload.source).toBe("web5");
  });

  it("creates a conversation if the principal has none", async () => {
    const response = await post({ kind: "test_event" }, key.plaintext);
    expect(response.statusCode).toBe(202);

    // Should have created a conversation.
    const conv = await db("conversations").where("principal_id", principalId).first();
    expect(conv).toBeTruthy();
    expect(conv.title).toContain("test_event");
  });

  it("reuses an existing event conversation if one exists", async () => {
    const convId = await insertConversation(db, principalId, {
      title: "Existing event conv",
      origin: "event",
    });

    const response = await post({ kind: "deploy" }, key.plaintext);
    expect(response.statusCode).toBe(202);

    const body = response.json() as { trigger_id: string };
    const row = await db("trigger_queue").where("id", body.trigger_id).first();
    expect(row.target_id).toBe(convId);
  });

  it("targets a specific conversation when conversation_id is provided", async () => {
    const convId = await insertConversation(db, principalId, {
      title: "Target conv",
    });

    const response = await post({ kind: "deploy", conversation_id: convId }, key.plaintext);
    expect(response.statusCode).toBe(202);

    const body = response.json() as { trigger_id: string };
    const row = await db("trigger_queue").where("id", body.trigger_id).first();
    expect(row.target_id).toBe(convId);
  });

  it("skips gateway conversations when auto-resuming (M27.D5)", async () => {
    // A gateway (e.g. WhatsApp) conversation is the most recently
    // updated for this principal. An event with no conversation_id
    // should NOT attach to it — it should create a fresh native
    // conversation instead.
    const waConv = await insertConversation(db, principalId, {
      title: "WhatsApp thread",
      origin: "whatsapp",
    });
    await db("conversations")
      .where("id", waConv)
      .update({
        gateway_kind: "whatsapp",
        gateway_peer_id: "447700900111@s.whatsapp.net",
        updated_at: new Date(Date.now() + 1000).toISOString(),
      });

    const response = await post({ kind: "deploy" }, key.plaintext);
    expect(response.statusCode).toBe(202);

    const body = response.json() as { trigger_id: string };
    const trigger = await db("trigger_queue").where("id", body.trigger_id).first();
    expect(trigger.target_id).not.toBe(waConv);

    const target = await db("conversations").where("id", trigger.target_id).first();
    expect(target.gateway_kind).toBeNull();
  });

  it("reuses a prior event conversation, skipping interactive and gateway threads", async () => {
    // /events resumes strictly its own origin. A more-recent socket
    // (interactive `sycamore chat`) thread and a gateway thread must
    // both be skipped — an event injection has its own conversation
    // lineage and must not dump into the operator's live chat.
    const eventConv = await insertConversation(db, principalId, {
      title: "Event thread",
      origin: "event",
    });
    const socketConv = await insertConversation(db, principalId, {
      title: "CLI chat",
      origin: "socket",
      updated_at: new Date(Date.now() + 500).toISOString(),
    });
    const waConv = await insertConversation(db, principalId, {
      title: "WhatsApp thread",
      origin: "whatsapp",
    });
    await db("conversations")
      .where("id", waConv)
      .update({
        gateway_kind: "whatsapp",
        gateway_peer_id: "447700900111@s.whatsapp.net",
        updated_at: new Date(Date.now() + 1000).toISOString(),
      });

    const response = await post({ kind: "deploy" }, key.plaintext);
    expect(response.statusCode).toBe(202);

    const body = response.json() as { trigger_id: string };
    const trigger = await db("trigger_queue").where("id", body.trigger_id).first();
    expect(trigger.target_id).toBe(eventConv);
    expect(trigger.target_id).not.toBe(socketConv);
    expect(trigger.target_id).not.toBe(waConv);
  });

  // ── Validation errors ────────────────────────────────────────

  it("returns 400 when kind is missing", async () => {
    const response = await post({ source: "web5" }, key.plaintext);
    expect(response.statusCode).toBe(400);
  });

  it("returns 400 when kind is empty", async () => {
    const response = await post({ kind: "" }, key.plaintext);
    expect(response.statusCode).toBe(400);
  });

  it.each([
    ["a non-object body", [1, 2, 3]],
    ["a non-string kind", { kind: 42 }],
    ["a whitespace-only kind", { kind: "   " }],
    ["an over-long kind", { kind: "x".repeat(1000) }],
    ["a non-string source", { kind: "deploy", source: { host: "web5" } }],
    ["an empty source", { kind: "deploy", source: "" }],
    ["a numeric conversation_id", { kind: "deploy", conversation_id: 7 }],
    ["an empty conversation_id", { kind: "deploy", conversation_id: "" }],
    ["an array as metadata", { kind: "deploy", metadata: ["a", "b"] }],
    ["a string as metadata", { kind: "deploy", metadata: "status=ok" }],
    ["metadata past the token limit", { kind: "deploy", metadata: { log: "y".repeat(20_000) } }],
  ])("returns 400 and queues nothing for %s", async (unusedLabel, body) => {
    const response = await server.inject({
      method: "POST",
      url: "/events",
      headers: { "content-type": "application/json", authorization: `Bearer ${key.plaintext}` },
      payload: JSON.stringify(body),
    });

    expect(response.statusCode).toBe(400);
    expect(await db("trigger_queue").count({ count: "*" })).toEqual([{ count: 0 }]);
  });

  it("trims kind and source, and keeps metadata as sent", async () => {
    const response = await post(
      { kind: "  deploy.finished ", source: " web5 ", metadata: { release: "1.0.1", ok: true } },
      key.plaintext,
    );
    expect(response.statusCode).toBe(202);

    const row = (await db("trigger_queue").first()) as { payload: string };
    expect(JSON.parse(row.payload)).toEqual({
      kind: "event",
      eventKind: "deploy.finished",
      source: "web5",
      metadata: { release: "1.0.1", ok: true },
    });
  });

  it("returns 404 for a nonexistent conversation_id", async () => {
    const response = await post({ kind: "test", conversation_id: randomUUID() }, key.plaintext);
    expect(response.statusCode).toBe(404);
  });

  it("returns 409 and queues nothing for an inner monologue conversation_id (M50)", async () => {
    const monologueId = await insertConversation(db, principalId, { origin: "monologue" });
    const response = await post({ kind: "test", conversation_id: monologueId }, key.plaintext);
    expect(response.statusCode).toBe(409);
    expect(await db("trigger_queue").where("target_id", monologueId)).toHaveLength(0);
  });

  // ── Auth errors ──────────────────────────────────────────────

  it("returns 401 with no auth header", async () => {
    const response = await post({ kind: "test" });
    expect(response.statusCode).toBe(401);
  });

  it("returns 403 with a key that lacks events.post scope", async () => {
    const chatKey = createTestKey();
    await insertApiKey(db, principalId, chatKey, ["chat"]);

    const response = await post({ kind: "test" }, chatKey.plaintext);
    expect(response.statusCode).toBe(403);
  });
});
