/**
 * Bearer-token authentication middleware.
 *
 * Validates `Authorization: Bearer syc_...` headers against the
 * api_keys table. Resolves the bearer token to a principal and a set
 * of scopes, then checks the route's required scope.
 *
 * Key lookup strategy: the bearer token's prefix + first 12 random
 * chars match the stored `key_id`, so we do a single-row DB lookup
 * followed by one scrypt verify. No table scan.
 *
 * Usage:
 *   server.addHook("preHandler", requireScope("events.post", db));
 */

import { scryptSync, timingSafeEqual } from "node:crypto";
import type { FastifyRequest, FastifyReply } from "fastify";
import type { Knex } from "knex";
import { log } from "../lib/log.js";

// ── Types ────────────────────────────────────────────────────────

export interface AuthenticatedRequest {
  principalId: string;
  keyId: string;
  scopes: string[];
}

// Extend Fastify's request with auth info.
declare module "fastify" {
  interface FastifyRequest {
    auth?: AuthenticatedRequest;
  }
}

// ── Key format constants ─────────────────────────────────────────

const KEY_PREFIXES = ["syc_dev_", "syc_live_"] as const;
const KEY_ID_RANDOM_CHARS = 12;
const SCRYPT_KEY_LEN = 64;

// ── Helpers ──────────────────────────────────────────────────────

/**
 * Extract the key_id from a bearer token.
 * The key_id is the prefix + first 12 chars of the random part.
 */
function extractKeyId(bearer: string): string | null {
  for (const prefix of KEY_PREFIXES) {
    if (bearer.startsWith(prefix)) {
      const randomPart = bearer.slice(prefix.length);
      if (randomPart.length < KEY_ID_RANDOM_CHARS) return null;
      return `${prefix}${randomPart.slice(0, KEY_ID_RANDOM_CHARS)}`;
    }
  }
  return null;
}

/**
 * Verify a bearer token against a stored scrypt hash.
 * Hash format: "scrypt:<hex-salt>:<hex-derived>"
 */
function verifyKeyHash(bearer: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;

  const salt = Buffer.from(parts[1], "hex");
  const expected = Buffer.from(parts[2], "hex");
  const derived = scryptSync(bearer, salt, SCRYPT_KEY_LEN);

  return timingSafeEqual(derived, expected);
}

// ── Middleware factory ────────────────────────────────────────────

/**
 * Create a Fastify preHandler that requires a valid bearer token
 * with the given scope. Attaches `request.auth` on success.
 */
export function requireScope(
  scope: string,
  db: Knex,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const header = request.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      log.debug("auth: missing or malformed Authorization header");
      void reply.status(401).send({ error: "Authorization header required." });
      return;
    }

    const bearer = header.slice(7); // Strip "Bearer "
    const keyId = extractKeyId(bearer);
    if (!keyId) {
      log.debug("auth: unrecognised key prefix");
      void reply.status(401).send({ error: "Invalid API key format." });
      return;
    }

    // Look up by key_id — single-row lookup.
    const row = await db("api_keys").where("key_id", keyId).first();

    if (!row) {
      log.debug("auth: key_id not found", { keyId });
      void reply.status(401).send({ error: "Invalid API key." });
      return;
    }

    // Check revocation.
    if (row.revoked_at) {
      log.debug("auth: key revoked", { keyId });
      void reply.status(401).send({ error: "API key has been revoked." });
      return;
    }

    // Check expiry.
    if (row.expires_at && new Date(row.expires_at as string) < new Date()) {
      log.debug("auth: key expired", { keyId });
      void reply.status(401).send({ error: "API key has expired." });
      return;
    }

    // Verify the hash.
    if (!verifyKeyHash(bearer, row.key_hash as string)) {
      log.debug("auth: hash verification failed", { keyId });
      void reply.status(401).send({ error: "Invalid API key." });
      return;
    }

    // Check scope.
    const scopes = JSON.parse(row.scopes as string) as string[];
    if (!scopes.includes(scope) && !scopes.includes("admin")) {
      log.debug("auth: insufficient scope", { keyId, required: scope, has: scopes });
      void reply.status(403).send({
        error: `Insufficient scope. Required: "${scope}".`,
      });
      return;
    }

    // Attach auth info to the request.
    request.auth = {
      principalId: row.principal_id as string,
      keyId,
      scopes,
    };

    // Opportunistically update last_used_at (fire-and-forget).
    void db("api_keys")
      .where("key_id", keyId)
      .update({ last_used_at: new Date().toISOString() })
      .catch((error: unknown) => {
        log.warn("auth: couldn't record the key's last use", { keyId, error });
      });

    log.debug("auth: authenticated", {
      keyId,
      principalId: row.principal_id,
      scope,
    });
  };
}
