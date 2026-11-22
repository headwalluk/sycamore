import { describe, it, expect, beforeEach } from "vitest";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import type { Knex } from "knex";
import { buildServer } from "../src/http/server.js";
import { requireScope } from "../src/http/auth.js";
import { createTestDb, insertPrincipal } from "./helpers/db.js";
import type { FastifyInstance } from "fastify";

// ── Key generation helper (mirrors cli/commands/apikey.ts) ───────

const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_LEN = 64;

function createTestKey(isDev = true): {
  plaintext: string;
  keyId: string;
  keyHash: string;
} {
  const prefix = isDev ? "syc_dev_" : "syc_live_";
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
  opts: { scopes?: string[]; revokedAt?: string; expiresAt?: string } = {},
): Promise<void> {
  await db("api_keys").insert({
    id: randomUUID(),
    principal_id: principalId,
    key_id: key.keyId,
    key_hash: key.keyHash,
    scopes: JSON.stringify(opts.scopes ?? ["chat"]),
    label: "test key",
    created_at: new Date().toISOString(),
    revoked_at: opts.revokedAt ?? null,
    expires_at: opts.expiresAt ?? null,
    metadata: "{}",
  });
}

// ── Test setup ──────────────────────────────────────────────────

describe("Bearer-token auth middleware", () => {
  let db: Knex;
  let principalId: string;
  let server: FastifyInstance;

  beforeEach(async () => {
    db = await createTestDb();
    principalId = await insertPrincipal(db, { display_name: "Auth Tester" });

    server = await buildServer();

    // Register a protected test route.
    server.get("/protected", { preHandler: requireScope("chat", db) }, async (request) => ({
      ok: true,
      principalId: request.auth?.principalId,
      keyId: request.auth?.keyId,
    }));

    server.get("/events-only", { preHandler: requireScope("events.post", db) }, async () => ({
      ok: true,
    }));
  });

  // ── Successful auth ──────────────────────────────────────────

  it("authenticates a valid bearer token with the required scope", async () => {
    const key = createTestKey();
    await insertApiKey(db, principalId, key, { scopes: ["chat"] });

    const response = await server.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { ok: boolean; principalId: string; keyId: string };
    expect(body.ok).toBe(true);
    expect(body.principalId).toBe(principalId);
    expect(body.keyId).toBe(key.keyId);
  });

  it("admin scope grants access to any route", async () => {
    const key = createTestKey();
    await insertApiKey(db, principalId, key, { scopes: ["admin"] });

    const response = await server.inject({
      method: "GET",
      url: "/events-only",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(response.statusCode).toBe(200);
  });

  it("accepts production-prefixed keys", async () => {
    const key = createTestKey(false); // syc_live_ prefix
    await insertApiKey(db, principalId, key, { scopes: ["chat"] });

    const response = await server.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(response.statusCode).toBe(200);
  });

  // ── Missing / malformed auth ─────────────────────────────────

  it("returns 401 when no Authorization header is present", async () => {
    const response = await server.inject({ method: "GET", url: "/protected" });
    expect(response.statusCode).toBe(401);
  });

  it("returns 401 for non-Bearer auth schemes", async () => {
    const response = await server.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: "Basic dXNlcjpwYXNz" },
    });
    expect(response.statusCode).toBe(401);
  });

  it("returns 401 for unrecognised key prefix", async () => {
    const response = await server.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: "Bearer bad_prefix_abc123" },
    });
    expect(response.statusCode).toBe(401);
  });

  it("returns 401 for a key_id that does not exist", async () => {
    const response = await server.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: "Bearer syc_dev_AAAAAAAAAAAA_not_real" },
    });
    expect(response.statusCode).toBe(401);
  });

  it("returns 401 for a wrong key (right prefix, wrong secret)", async () => {
    const key = createTestKey();
    await insertApiKey(db, principalId, key, { scopes: ["chat"] });

    // Tamper with the key: keep the key_id-matching prefix, change the rest.
    const tampered = key.plaintext.slice(0, 20) + "XXXXXXXXXXX";

    const response = await server.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: `Bearer ${tampered}` },
    });
    expect(response.statusCode).toBe(401);
  });

  // ── Revoked and expired keys ─────────────────────────────────

  it("returns 401 for a revoked key", async () => {
    const key = createTestKey();
    await insertApiKey(db, principalId, key, {
      scopes: ["chat"],
      revokedAt: new Date().toISOString(),
    });

    const response = await server.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });
    expect(response.statusCode).toBe(401);
  });

  it("returns 401 for an expired key", async () => {
    const key = createTestKey();
    await insertApiKey(db, principalId, key, {
      scopes: ["chat"],
      expiresAt: new Date(Date.now() - 60_000).toISOString(), // 1 min ago
    });

    const response = await server.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });
    expect(response.statusCode).toBe(401);
  });

  // ── Scope enforcement ────────────────────────────────────────

  it("returns 403 when the key lacks the required scope", async () => {
    const key = createTestKey();
    await insertApiKey(db, principalId, key, { scopes: ["chat"] });

    const response = await server.inject({
      method: "GET",
      url: "/events-only", // requires events.post
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(response.statusCode).toBe(403);
    const body = response.json() as { error: string };
    expect(body.error).toContain("events.post");
  });
});
