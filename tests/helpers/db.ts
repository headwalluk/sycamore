/**
 * Test helpers for database operations.
 *
 * Provides a fresh in-memory SQLite instance with all migrations applied,
 * plus factory functions for creating test rows in core tables.
 */

import knex, { type Knex } from "knex";
import { randomUUID } from "node:crypto";

/**
 * Create a fresh in-memory SQLite database with all migrations applied.
 * Each call returns an isolated instance — no shared state between tests.
 */
export async function createTestDb(): Promise<Knex> {
  const db = knex({
    client: "better-sqlite3",
    connection: { filename: ":memory:" },
    useNullAsDefault: true,
    pool: {
      afterCreate(
        conn: { pragma: (stmt: string) => unknown },
        done: (err: unknown, conn: unknown) => void,
      ) {
        try {
          conn.pragma("foreign_keys = ON");
          conn.pragma("journal_mode = WAL");
          conn.pragma("busy_timeout = 5000");
          done(null, conn);
        } catch (err) {
          done(err, conn);
        }
      },
    },
    migrations: {
      directory: "./src/db/migrations",
      extension: "ts",
    },
  });

  await db.migrate.latest();
  return db;
}

/** ISO-8601 timestamp for test data. */
function now(): string {
  return new Date().toISOString();
}

/** Insert a test principal and return its id. */
export async function insertPrincipal(
  db: Knex,
  overrides: Partial<{
    id: string;
    kind: string;
    display_name: string;
    auth_metadata: string;
    created_at: string;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  await db("principals").insert({
    id,
    kind: overrides.kind ?? "user",
    display_name: overrides.display_name ?? "Test User",
    auth_metadata: overrides.auth_metadata ?? "{}",
    created_at: overrides.created_at ?? now(),
  });
  return id;
}

/** Insert a test conversation and return its id. */
export async function insertConversation(
  db: Knex,
  principalId: string,
  overrides: Partial<{
    id: string;
    title: string;
    model_alias: string;
    created_at: string;
    updated_at: string;
    status: string;
    metadata: string;
    origin: string;
    contact_id: string | null;
    locale: string | null;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  const ts = now();
  await db("conversations").insert({
    id,
    principal_id: principalId,
    title: overrides.title ?? "Test Conversation",
    model_alias: overrides.model_alias ?? "default",
    created_at: overrides.created_at ?? ts,
    updated_at: overrides.updated_at ?? ts,
    status: overrides.status ?? "active",
    metadata: overrides.metadata ?? "{}",
    origin: overrides.origin ?? "socket",
    contact_id: overrides.contact_id ?? null,
    locale: overrides.locale ?? null,
  });
  return id;
}

/** Insert a test turn and return its id. */
export async function insertTurn(
  db: Knex,
  conversationId: string,
  sequence: number,
  overrides: Partial<{
    id: string;
    trigger_kind: string;
    trigger: string;
    model_alias: string;
    created_at: string;
    completed_at: string;
    assistant_blocks: string;
    tool_results: string;
    model: string;
    provider_name: string;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  await db("turns").insert({
    id,
    conversation_id: conversationId,
    sequence,
    created_at: overrides.created_at ?? now(),
    completed_at: overrides.completed_at ?? null,
    trigger_kind: overrides.trigger_kind ?? "human",
    trigger: overrides.trigger ?? '{"kind":"human","text":"hello"}',
    assistant_blocks: overrides.assistant_blocks ?? "[]",
    tool_results: overrides.tool_results ?? "[]",
    model_alias: overrides.model_alias ?? "default",
    ...(overrides.model !== undefined ? { model: overrides.model } : {}),
    ...(overrides.provider_name !== undefined ? { provider_name: overrides.provider_name } : {}),
  });
  return id;
}

/** Insert a test API key and return its id. */
export async function insertApiKey(
  db: Knex,
  principalId: string,
  overrides: Partial<{
    id: string;
    key_id: string;
    key_hash: string;
    scopes: string;
    label: string;
    created_at: string;
    expires_at: string;
    revoked_at: string;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  await db("api_keys").insert({
    id,
    principal_id: principalId,
    key_id: overrides.key_id ?? `syc_dev_${randomUUID().slice(0, 12)}`,
    key_hash: overrides.key_hash ?? "scrypt:deadbeef:cafebabe",
    scopes: overrides.scopes ?? '["chat"]',
    label: overrides.label ?? "Test Key",
    created_at: overrides.created_at ?? now(),
    expires_at: overrides.expires_at ?? null,
    revoked_at: overrides.revoked_at ?? null,
    metadata: "{}",
  });
  return id;
}

/** Insert a test contact and return its id. */
export async function insertContact(
  db: Knex,
  overrides: Partial<{
    id: string;
    display_name: string;
    slug: string;
    principal_id: string;
    bio_path: string;
    notes: string;
    created_at: string;
    updated_at: string;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  const ts = now();
  const displayName = overrides.display_name ?? "Test Contact";
  await db("contacts").insert({
    id,
    display_name: displayName,
    slug: overrides.slug ?? displayName.toLowerCase().replace(/\s+/g, "-"),
    principal_id: overrides.principal_id ?? null,
    bio_path: overrides.bio_path ?? null,
    notes: overrides.notes ?? null,
    created_at: overrides.created_at ?? ts,
    updated_at: overrides.updated_at ?? ts,
    metadata: "{}",
  });
  return id;
}

/** Insert a test contact_identifier and return its id. */
export async function insertContactIdentifier(
  db: Knex,
  contactId: string,
  overrides: Partial<{
    id: string;
    kind: string;
    value: string;
    label: string;
    is_primary: number;
    gateway_allowed: number;
    verified: number;
    created_at: string;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  await db("contact_identifiers").insert({
    id,
    contact_id: contactId,
    kind: overrides.kind ?? "email",
    value: overrides.value ?? `test-${randomUUID().slice(0, 8)}@example.com`,
    label: overrides.label ?? null,
    is_primary: overrides.is_primary ?? 0,
    gateway_allowed: overrides.gateway_allowed ?? 0,
    verified: overrides.verified ?? 0,
    created_at: overrides.created_at ?? now(),
  });
  return id;
}

/** Insert a test memory_strategy_state row and return its id. */
export async function insertStrategyState(
  db: Knex,
  overrides: Partial<{
    id: string;
    strategy_name: string;
    scope_kind: string;
    scope_id: string;
    state: string;
    updated_at: string;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  await db("memory_strategy_state").insert({
    id,
    strategy_name: overrides.strategy_name ?? "standard-2026-04",
    scope_kind: overrides.scope_kind ?? "global",
    scope_id: overrides.scope_id ?? "_global",
    state: overrides.state ?? "{}",
    updated_at: overrides.updated_at ?? now(),
  });
  return id;
}

/** Insert a test trigger_queue entry and return its id. */
export async function insertTriggerQueueEntry(
  db: Knex,
  overrides: Partial<{
    id: string;
    kind: string;
    target_kind: string;
    target_id: string;
    payload: string;
    enqueued_at: string;
    not_before: string;
    status: string;
    picked_up_at: string;
    processed_at: string;
    attempts: number;
    last_error: string;
    resulting_turn_id: string;
  }> = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  const ts = now();
  await db("trigger_queue").insert({
    id,
    kind: overrides.kind ?? "event",
    target_kind: overrides.target_kind ?? "conversation",
    target_id: overrides.target_id ?? randomUUID(),
    payload: overrides.payload ?? '{"kind":"human","text":"test trigger"}',
    enqueued_at: overrides.enqueued_at ?? ts,
    not_before: overrides.not_before ?? ts,
    status: overrides.status ?? "pending",
    picked_up_at: overrides.picked_up_at ?? null,
    processed_at: overrides.processed_at ?? null,
    attempts: overrides.attempts ?? 0,
    last_error: overrides.last_error ?? null,
    resulting_turn_id: overrides.resulting_turn_id ?? null,
  });
  return id;
}
