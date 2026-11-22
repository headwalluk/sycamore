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
import { MONOLOGUE_READ_ONLY_MESSAGE } from "../../monologue/conversation.js";

export interface EventRouteDeps {
  db: Knex;
}

interface EventRequestBody {
  kind: string;
  source?: string;
  metadata?: Record<string, unknown>;
  conversation_id?: string;
}

export function eventsRoute(deps: EventRouteDeps): FastifyPluginAsync {
  return async (server: FastifyInstance): Promise<void> => {
    server.post(
      "/events",
      { preHandler: requireScope("events.post", deps.db) },
      async (request, reply) => {
        const body = request.body as EventRequestBody | null;

        if (!body || typeof body.kind !== "string" || body.kind.trim().length === 0) {
          void reply
            .status(400)
            .send({ error: '"kind" is required and must be a non-empty string.' });
          return;
        }

        const principalId = request.auth!.principalId;
        const kind = body.kind.trim();

        // Determine the target conversation.
        let targetId: string;
        if (body.conversation_id) {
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
