/**
 * Turn lifecycle manager.
 *
 * Handles the DB operations for a turn's lifecycle:
 *   1. Create an in-flight turn row (completed_at = null)
 *   2. Update with the provider response on completion
 *   3. Mark as failed if dispatch errors
 *
 * Also manages conversation creation for new chats.
 */

import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { findContactByPrincipal } from "../contacts/queries.js";
import type { CanonicalResponse, ContentBlock } from "../providers/types.js";
import type { Trigger } from "./triggers.js";

// ── Conversation management ───────────────────────────────────────

/**
 * Conversation provenance — which surface created a conversation. Set
 * once at creation, never mutated. Distinct from two neighbouring
 * concepts it's easy to conflate:
 *
 *   - `gateway_kind` / `gateway_peer_id` — a *routing binding* (where a
 *     reply is delivered). Stays for delivery; not a provenance marker.
 *   - `DispatchContext.surface` — which adapter is handling a *live*
 *     request right now (only "cli" today). A request's surface and a
 *     conversation's origin usually agree but answer different
 *     questions.
 *
 * `socket` is the unix-socket surface — the TUI and sycamore-web ride
 * it; internally the dispatcher's `Surface` calls it "cli".
 * Origin gives resume logic a positive predicate ("conversations this
 * surface created") instead of the old `gateway_kind IS NULL` proxy,
 * which lumped silent-cron threads in with interactive ones and let
 * the old `sycamore chat` client resume into a cron's ephemeral
 * conversation.
 */
export const CONVERSATION_ORIGIN = {
  /** The TUI or sycamore-web, over the unix socket. */
  socket: "socket",
  /**
   * The removed HTTP `POST /chat` route. Nothing creates these any more;
   * the value stays so existing rows still name where they came from.
   */
  http: "http",
  /**
   * The removed WhatsApp gateway. Nothing creates these any more; the
   * value stays so existing rows still name where they came from.
   */
  whatsapp: "whatsapp",
  /** Cron firings (silent ephemeral + auto-fallback). */
  cron: "cron",
  /** HTTP `/events` injection (email/event triggers — never a chat channel). */
  event: "event",
  /**
   * The agent's inner monologue (M50): internal, never a chat channel, and
   * never resumed by a human surface.
   */
  monologue: "monologue",
} as const;

export type ConversationOrigin = (typeof CONVERSATION_ORIGIN)[keyof typeof CONVERSATION_ORIGIN];

export interface CreateConversationInput {
  principalId: string;
  title: string;
  modelAlias: string;
  /**
   * Which surface is creating this conversation. Required (no default)
   * so every creation site — including any future surface — must
   * declare its provenance at the compiler level. See
   * `CONVERSATION_ORIGIN` for why a silent default would be a
   * regression risk.
   */
  origin: ConversationOrigin;
  /**
   * Contact on the other end of this conversation — the per-contact
   * short-term memory key. When omitted, resolves from the principal's
   * paired self-contact (M27.1 invariant). Callers that already know
   * the contact pass it explicitly.
   * Falls back to null if no self-contact is found, which happens in
   * tests with fixture principals that skip `ensureSelfContact`; the
   * column is nullable so that's a recoverable state, not a throw.
   */
  contactId?: string | null;
  /**
   * Arbitrary JSON metadata stored on the conversation row. Defaults to
   * `{}` when omitted. Used to tag provenance — e.g. silent-cron
   * firings stamp `{ source: "cron", cronJobId, ephemeral: true }` so
   * the conversation-pruning housekeeping can identify and reap them.
   */
  metadata?: Record<string, unknown>;
}

/**
 * Find the most recent active conversation for a principal whose
 * `origin` is one of `origins`. Each surface auto-resumes only the
 * conversations it created — the socket resumes `[socket]`, HTTP
 * `/events` resumes `[event]`, and so on — so a cron's ephemeral
 * thread (origin `cron`) can never be picked up by an interactive
 * client. This replaces the old `gateway_kind IS NULL` proxy, which
 * was too broad: it excluded gateway threads but not cron/event ones.
 *
 * Returns `undefined` when no matching conversation exists; callers
 * decide whether to create a fresh one or proceed without. See
 * `CONVERSATION_ORIGIN` and M27.D5 for the history.
 */
export async function findMostRecentConversationByOrigin(
  db: Knex,
  principalId: string,
  origins: ConversationOrigin[],
): Promise<Record<string, unknown> | undefined> {
  return db("conversations")
    .where("principal_id", principalId)
    .where("status", "active")
    .whereIn("origin", origins)
    .orderBy("updated_at", "desc")
    .first();
}

export async function createConversation(
  db: Knex,
  input: CreateConversationInput,
): Promise<string> {
  const id = randomUUID();
  const now = new Date().toISOString();

  // The inner monologue (M50) belongs to the agent, not to a contact, so it
  // never takes the principal's self-contact: that would file its
  // consolidations under the operator's own short-term bucket.
  const isMonologue = input.origin === CONVERSATION_ORIGIN.monologue;
  let contactId: string | null = input.contactId ?? null;
  if (contactId === null && !isMonologue) {
    const selfContact = await findContactByPrincipal(db, input.principalId);
    contactId = selfContact?.id ?? null;
  }

  await db("conversations").insert({
    id,
    principal_id: input.principalId,
    title: input.title,
    model_alias: input.modelAlias,
    created_at: now,
    updated_at: now,
    status: "active",
    metadata: input.metadata ? JSON.stringify(input.metadata) : "{}",
    contact_id: contactId,
    origin: input.origin,
  });

  log.debug("conversation created", { id, principalId: input.principalId, contactId });
  return id;
}

// ── Turn lifecycle ──────────────────────────��─────────────────────

export interface CreateTurnInput {
  conversationId: string;
  trigger: Trigger;
  modelAlias: string;
}

/**
 * Get the next sequence number for a turn in a conversation.
 */
async function nextSequence(db: Knex, conversationId: string): Promise<number> {
  const result = await db("turns")
    .where("conversation_id", conversationId)
    .max("sequence as maxSeq")
    .first();
  const max = (result?.maxSeq as number | null) ?? 0;
  return max + 1;
}

/**
 * Create an in-flight turn row. completed_at is null, signalling that
 * this turn is being processed. The scheduler uses this for crash recovery.
 */
export async function createInflightTurn(
  db: Knex,
  input: CreateTurnInput,
): Promise<{ turnId: string; sequence: number; createdAt: string }> {
  const turnId = randomUUID();
  const sequence = await nextSequence(db, input.conversationId);
  const now = new Date().toISOString();

  await db("turns").insert({
    id: turnId,
    conversation_id: input.conversationId,
    sequence,
    created_at: now,
    completed_at: null,
    trigger_kind: input.trigger.kind,
    trigger: JSON.stringify(input.trigger),
    assistant_blocks: "[]",
    tool_results: "[]",
    model_alias: input.modelAlias,
  });

  // Bump conversation updated_at.
  await db("conversations").where("id", input.conversationId).update({ updated_at: now });

  log.debug("in-flight turn created", {
    turnId,
    conversationId: input.conversationId,
    sequence,
    triggerKind: input.trigger.kind,
  });

  return { turnId, sequence, createdAt: now };
}

/**
 * Complete a turn with the provider's response.
 */
export async function completeTurn(
  db: Knex,
  turnId: string,
  response: CanonicalResponse,
  toolResults: ContentBlock[] = [],
): Promise<void> {
  const now = new Date().toISOString();

  await db("turns")
    .where("id", turnId)
    .update({
      completed_at: now,
      assistant_blocks: JSON.stringify(response.content),
      tool_results: JSON.stringify(toolResults),
      provider_name: response.provider,
      model: response.model,
      usage: JSON.stringify(response.usage),
    });

  log.debug("turn completed", {
    turnId,
    provider: response.provider,
    model: response.model,
    stopReason: response.stopReason,
  });
}

/**
 * Mark a turn as failed (with an error in assistant_blocks).
 */
export async function failTurn(db: Knex, turnId: string, error: string): Promise<void> {
  const now = new Date().toISOString();

  await db("turns")
    .where("id", turnId)
    .update({
      completed_at: now,
      assistant_blocks: JSON.stringify([{ type: "text", text: `[Error: ${error}]` }]),
    });

  log.warn("turn failed", { turnId, error });
}
