/**
 * POST /events — authenticated event ingestion.
 *
 * External systems push events here (CPU alerts, deploy notifications,
 * mail arrivals, etc.). Each event is inserted into the trigger_queue
 * as a pending trigger for the scheduler to pick up.
 *
 * Requires a bearer token with the `events.post` scope.
 */

import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { Knex } from "knex";
import { log } from "../../lib/log.js";
import { requireScope } from "../auth.js";
import {
  createConversation,
  findMostRecentConversationByOrigin,
  CONVERSATION_ORIGIN,
} from "../../chat/turn-manager.js";
import type { EventTrigger } from "../../chat/triggers.js";
import { EVENT_LIMITS } from "../../constants.js";
import { estimateTokens } from "../../memory/token-estimator.js";
import { MONOLOGUE_READ_ONLY_MESSAGE } from "../../monologue/conversation.js";

export interface EventRouteDeps {
  db: Knex;
}

/** A `POST /events` body, parsed: every field present is the right shape and size. */
export interface EventRequestBody {
  kind: string;
  source?: string;
  metadata?: Record<string, unknown>;
  conversation_id?: string;
}

export type EventBodyParse = { ok: true; body: EventRequestBody } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A required or optional label: a non-empty string within its token limit. */
function parseLabel(
  raw: Record<string, unknown>,
  field: string,
  maxTokens: number,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  const value = raw[field];
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, error: `"${field}" must be a non-empty string.` };
  }
  const trimmed = value.trim();
  if (estimateTokens(trimmed) > maxTokens) {
    return { ok: false, error: `"${field}" is too long (at most about ${maxTokens} tokens).` };
  }
  return { ok: true, value: trimmed };
}

/**
 * Parse a raw `/events` body into its typed shape, or say what's wrong.
 * Fields this endpoint doesn't know are ignored, as before.
 */
export function parseEventBody(raw: unknown): EventBodyParse {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "The body must be a JSON object." };
  }

  const kind = parseLabel(raw, "kind", EVENT_LIMITS.KIND_MAX_TOKENS);
  if (!kind.ok) return kind;
  if (kind.value === undefined) {
    return { ok: false, error: '"kind" is required and must be a non-empty string.' };
  }

  const source = parseLabel(raw, "source", EVENT_LIMITS.SOURCE_MAX_TOKENS);
  if (!source.ok) return source;

  const rawConversationId = raw.conversation_id;
  const isUsableConversationId =
    typeof rawConversationId === "string" && rawConversationId.length > 0;
  if (rawConversationId !== undefined && !isUsableConversationId) {
    return { ok: false, error: '"conversation_id" must be a non-empty string.' };
  }
  const conversationId = isUsableConversationId ? rawConversationId : undefined;

  const metadata = raw.metadata;
  if (metadata !== undefined) {
    if (!isPlainObject(metadata)) {
      return { ok: false, error: '"metadata" must be a JSON object.' };
    }
    const shownToTheModel = JSON.stringify(metadata, null, 2);
    if (estimateTokens(shownToTheModel) > EVENT_LIMITS.METADATA_MAX_TOKENS) {
      return {
        ok: false,
        error: `"metadata" is too large (at most about ${EVENT_LIMITS.METADATA_MAX_TOKENS} tokens as JSON).`,
      };
    }
  }

  return {
    ok: true,
    body: {
      kind: kind.value,
      ...(source.value !== undefined && { source: source.value }),
      ...(metadata !== undefined && { metadata }),
      ...(conversationId !== undefined && { conversation_id: conversationId }),
    },
  };
}

export function eventsRoute(deps: EventRouteDeps): FastifyPluginAsync {
  return async (server: FastifyInstance): Promise<void> => {
    server.post(
      "/events",
      { preHandler: requireScope("events.post", deps.db) },
      async (request, reply) => {
        const parsed = parseEventBody(request.body);
        if (!parsed.ok) {
          log.warn("events: refused a malformed event", { error: parsed.error });
          void reply.status(400).send({ error: parsed.error });
          return;
        }
        const body = parsed.body;

        const principalId = request.auth!.principalId;
        const kind = body.kind;

        // Determine the target conversation.
        let targetId: string;
        if (body.conversation_id !== undefined) {
          // Validate the conversation exists and belongs to this principal.
          const conv = await deps
            .db("conversations")
            .where("id", body.conversation_id)
            .where("principal_id", principalId)
            .first();
          if (!conv) {
            void reply.status(404).send({ error: "Conversation not found." });
            return;
          }
          if (conv.origin === CONVERSATION_ORIGIN.monologue) {
            log.warn("events: refused an event into the inner monologue", {
              conversationId: body.conversation_id,
            });
            void reply.status(409).send({ error: MONOLOGUE_READ_ONLY_MESSAGE });
            return;
          }
          targetId = body.conversation_id;
        } else {
          // Auto-resume the most recent event-origin conversation, or
          // create a fresh one. Strictly event-origin so an event
          // trigger never lands in the operator's interactive socket
          // thread and vice versa (M27.D5 / CONVERSATION_ORIGIN).
          const recent = await findMostRecentConversationByOrigin(deps.db, principalId, [
            CONVERSATION_ORIGIN.event,
          ]);

          if (recent) {
            targetId = recent.id as string;
          } else {
            // Create a conversation for the event. Uses the shared
            // createConversation helper so contact_id is resolved
            // from the principal's self-contact (M27.3) consistently
            // with the socket and HTTP chat paths.
            targetId = await createConversation(deps.db, {
              principalId,
              title: `Event: ${kind}`,
              modelAlias: "default",
              origin: CONVERSATION_ORIGIN.event,
            });
          }
        }

        // Build the trigger payload.
        const trigger: EventTrigger = {
          kind: "event",
          eventKind: kind,
          ...(body.source && { source: body.source }),
          ...(body.metadata && { metadata: body.metadata }),
        };

        const triggerId = randomUUID();
        const now = new Date().toISOString();

        await deps.db("trigger_queue").insert({
          id: triggerId,
          kind: "event",
          target_kind: "conversation",
          target_id: targetId,
          payload: JSON.stringify(trigger),
          enqueued_at: now,
          not_before: now,
          status: "pending",
          attempts: 0,
        });

        log.info("event ingested", {
          triggerId,
          eventKind: kind,
          source: body.source,
          principalId,
          targetId,
        });

        void reply.status(202);
        return {
          trigger_id: triggerId,
          status: "queued",
        };
      },
    );
  };
}
