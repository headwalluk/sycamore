/**
 * API key management commands.
 *
 * API keys authenticate principals to Sycamore's REST API. Each key
 * has a set of scopes controlling what the holder can do. Keys are
 * hashed with scrypt before storage — the plaintext is shown exactly
 * once at issuance and cannot be retrieved.
 */

import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { Command } from "commander";
import type { Knex } from "knex";
import { config } from "../../config/index.js";
import { table, kv, relativeTime } from "../format.js";

const KEY_PREFIX_DEV = "syc_dev_";
const KEY_PREFIX_LIVE = "syc_live_";
const KEY_BYTES = 32;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_LEN = 64;

/**
 * Generate a new API key and its hash.
 * Returns { plaintext, keyId, keyHash }.
 */
function generateKey(isDev: boolean): { plaintext: string; keyId: string; keyHash: string } {
  const prefix = isDev ? KEY_PREFIX_DEV : KEY_PREFIX_LIVE;
  const raw = randomBytes(KEY_BYTES).toString("base64url");
  const plaintext = `${prefix}${raw}`;

  // keyId is the first 12 chars after the prefix — enough to identify.
  const keyId = `${prefix}${raw.slice(0, 12)}`;

  // Hash with scrypt (Node built-in, zero dependencies).
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(plaintext, salt, SCRYPT_KEY_LEN);
  const keyHash = `scrypt:${salt.toString("hex")}:${derived.toString("hex")}`;

  return { plaintext, keyId, keyHash };
}

const VALID_SCOPES = [
  "chat",
  "chat.read",
  "events.post",
  "tasks.create",
  "tasks.manage",
  "crons.create",
  "crons.manage",
  "admin",
] as const;

function parseScopes(input: string): string[] {
  const scopes = input
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const scope of scopes) {
    if (!VALID_SCOPES.includes(scope as (typeof VALID_SCOPES)[number])) {
      throw new Error(`Unknown scope "${scope}". Valid scopes: ${VALID_SCOPES.join(", ")}`);
    }
  }
  return scopes;
}

function parseDuration(input: string): string {
  const match = input.match(/^(\d+)(d|h|m|y)$/);
  if (!match) {
    throw new Error(`Invalid duration "${input}". Examples: 90d, 24h, 1y`);
  }
  const [, countStr, unit] = match;
  const count = parseInt(countStr, 10);
  const ms = {
    m: count * 60 * 1000,
    h: count * 60 * 60 * 1000,
    d: count * 24 * 60 * 60 * 1000,
    y: count * 365 * 24 * 60 * 60 * 1000,
  }[unit]!;
  return new Date(Date.now() + ms).toISOString();
}

export function registerApikeyCommands(program: Command, db: Knex): void {
  const cmd = program
    .command("apikey")
    .description("Manage API keys for the HTTP listener (off by default)");

  cmd
    .command("list")
    .description("List API keys")
    .option("--principal <id>", "Filter by principal ID")
    .option("--all", "Include revoked keys")
    .action(async (opts: { principal?: string; all?: boolean }) => {
      let query = db("api_keys")
        .join("principals", "api_keys.principal_id", "principals.id")
        .select(
          "api_keys.key_id",
          "api_keys.label",
          "api_keys.scopes",
          "api_keys.created_at",
          "api_keys.expires_at",
          "api_keys.revoked_at",
          "principals.display_name as principal_name",
        )
        .orderBy("api_keys.created_at", "desc");

      if (opts.principal) {
        query = query.where("api_keys.principal_id", opts.principal);
      }
      if (!opts.all) {
        query = query.whereNull("api_keys.revoked_at");
      }

      const rows = await query;
      if (rows.length === 0) {
        console.log("No API keys found.");
        return;
      }

      const data = rows.map(
        (r: {
          key_id: string;
          principal_name: string;
          label: string;
          scopes: string;
          created_at: string;
          revoked_at: string | null;
        }) => {
          const scopes = JSON.parse(r.scopes) as string[];
          const status = r.revoked_at ? "revoked" : "active";
          return [
            r.key_id,
            r.principal_name,
            r.label,
            scopes.join(","),
            status,
            relativeTime(r.created_at),
          ];
        },
      );
      console.log(table(["Key ID", "Principal", "Label", "Scopes", "Status", "Created"], data));
    });

  cmd
    .command("issue")
    .description("Issue a new API key")
    .requiredOption("--principal <id>", "Principal to issue for")
    .requiredOption("--label <label>", "Human-readable label")
    .option("--scopes <scopes>", "Comma-separated scopes", "chat")
    .option("--expires <duration>", "Expiry duration (e.g. 90d, 1y)")
    .action(
      async (opts: { principal: string; label: string; scopes: string; expires?: string }) => {
        // Validate principal exists.
        const principal = await db("principals").where("id", opts.principal).first();
        if (!principal) {
          console.error(`Principal "${opts.principal}" not found.`);
          process.exitCode = 1;
          return;
        }

        let scopes: string[];
        try {
          scopes = parseScopes(opts.scopes);
        } catch (err) {
          console.error((err as Error).message);
          process.exitCode = 1;
          return;
        }

        let expiresAt: string | null = null;
        if (opts.expires) {
          try {
            expiresAt = parseDuration(opts.expires);
          } catch (err) {
            console.error((err as Error).message);
            process.exitCode = 1;
            return;
          }
        }

        const isDev = config.env !== "production";
        const { plaintext, keyId, keyHash } = generateKey(isDev);

        await db("api_keys").insert({
          id: randomUUID(),
          principal_id: opts.principal,
          key_id: keyId,
          key_hash: keyHash,
          scopes: JSON.stringify(scopes),
          label: opts.label,
          created_at: new Date().toISOString(),
          expires_at: expiresAt,
          metadata: "{}",
        });

        console.log("Key issued successfully.\n");
        console.log(
          kv([
            ["Key ID", keyId],
            ["Full key", plaintext],
            ["Principal", `${principal.display_name as string} (${opts.principal})`],
            ["Scopes", scopes.join(", ")],
            ["Label", opts.label],
            ...(expiresAt ? [["Expires", expiresAt] as [string, string]] : []),
          ]),
        );
        console.log("\n  Save this key now — it cannot be retrieved later.");
      },
    );

  cmd
    .command("revoke <key_id>")
    .description("Revoke an API key by its short ID")
    .option("--force", "Skip confirmation")
    .action(async (keyId: string, opts: { force?: boolean }) => {
      const row = await db("api_keys").where("key_id", keyId).first();
      if (!row) {
        console.error(`API key "${keyId}" not found.`);
        process.exitCode = 1;
        return;
      }

      if (row.revoked_at) {
        console.error(`API key "${keyId}" is already revoked.`);
        process.exitCode = 1;
        return;
      }

      if (!opts.force) {
        console.error(
          `Use --force to confirm revocation of key "${keyId}" (label: ${row.label as string}).`,
        );
        process.exitCode = 1;
        return;
      }

      await db("api_keys").where("key_id", keyId).update({
        revoked_at: new Date().toISOString(),
      });

      console.log(`API key "${keyId}" revoked.`);
    });
}
