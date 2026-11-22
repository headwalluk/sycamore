/**
 * Trigger runner — dispatches a trigger_queue row through Flow A.
 *
 * Takes a single trigger row, resolves its target conversation,
 * renders the trigger as a user message, builds a canonical request,
 * dispatches to the provider, and updates both the turn and the
 * trigger_queue row.
 *
 * Retry logic: transient failures (HTTP 429/5xx, network errors)
 * are retried with exponential backoff. Terminal failures (auth,
 * validation) are marked as failed immediately.
 */

import { config } from "../config/index.js";
import { log } from "../lib/log.js";
import { resolveAlias } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import { lookupTargetModalities } from "../providers/catalogue.js";
import { buildChatRequest } from "../chat/request-builder.js";
import { dispatchWithToolLoop } from "../chat/dispatch.js";
import { renderTriggerAsUserMessage, type Trigger } from "../chat/triggers.js";
import { createInflightTurn, completeTurn, failTurn } from "../chat/turn-manager.js";
import { runPostTurnMaintenance } from "../chat/post-turn.js";
import { findContact } from "../contacts/queries.js";
import { buildPeerIdentityBlock } from "../contacts/bio-loader.js";
import { buildAddressBookRosterBlock } from "../contacts/roster.js";
import { buildInterAgentBlock } from "../contacts/inter-agent-block.js";
import { resolveLocale } from "../locale/index.js";
import { getConversationWatermark } from "../memory/consolidation-executor.js";
import { writeTriggerCapture, writeTriggerCaptureError } from "./capture.js";
import type { TriggerQueueRow, TriggerRunnerDeps } from "./types.js";

/**
 * Classify whether an error is retryable (transient) or terminal.
 * Transient: rate limits, server errors, network failures.
 * Terminal: auth failures, validation errors, missing resources.
 */
function isRetryable(error: Error): boolean {
  const msg = error.message.toLowerCase();
  if (msg.includes("429") || msg.includes("rate limit")) return true;
  if (msg.includes("500") || msg.includes("502") || msg.includes("503") || msg.includes("504"))
    return true;
  if (msg.includes("fetch failed") || msg.includes("network") || msg.includes("timeout"))
    return true;
  if (msg.includes("econnrefused") || msg.includes("econnreset") || msg.includes("etimedout"))
    return true;
  return false;
}

/**
 * Dispatch a single trigger through the Flow A pipeline.
 */
export async function runTrigger(
  row: TriggerQueueRow,
  deps: TriggerRunnerDeps,
  retryConfig: { retryLimit: number; retryBackoffSeconds: number },
): Promise<void> {
  const { db } = deps;
  let trigger: Trigger;

  try {
    trigger = JSON.parse(row.payload) as Trigger;
  } catch (err) {
    log.error("trigger payload is not valid JSON", { triggerId: row.id, error: err });
    await db("trigger_queue").where("id", row.id).update({
      status: "failed",
      processed_at: new Date().toISOString(),
      last_error: "Invalid trigger payload JSON",
    });
    return;
  }

  // Resolve the model alias. Use the conversation's model_alias if available,
  // otherwise fall back to "default".
  const conversation = await db("conversations").where("id", row.target_id).first();
  if (!conversation) {
    log.error("trigger targets nonexistent conversation", {
      triggerId: row.id,
      conversationId: row.target_id,
    });
    await db("trigger_queue")
      .where("id", row.id)
      .update({
        status: "failed",
        processed_at: new Date().toISOString(),
        last_error: `Conversation ${row.target_id} not found`,
      });
    return;
  }

  // Tools act with the authority of the conversation's owner, not the
  // node's operator: program tools check ownership against this, so an
  // event in principal B's conversation must not act as principal A.
  const conversationPrincipalId: unknown = conversation.principal_id;
  if (typeof conversationPrincipalId !== "string" || conversationPrincipalId.length === 0) {
    log.error("trigger targets a conversation with no owning principal", {
      triggerId: row.id,
      conversationId: row.target_id,
    });
    await db("trigger_queue")
      .where("id", row.id)
      .update({
        status: "failed",
        processed_at: new Date().toISOString(),
        last_error: `Conversation ${row.target_id} has no owning principal`,
      });
    return;
  }

  const alias = (conversation.model_alias as string) ?? "default";
  let resolved;
  try {
    resolved = resolveAlias(alias, deps.aliases);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error("trigger alias resolution failed", { triggerId: row.id, alias, error: msg });
    await db("trigger_queue").where("id", row.id).update({
      status: "failed",
      processed_at: new Date().toISOString(),
      last_error: msg,
    });
    return;
  }

  const provider = getProvider(resolved.target.provider);
  if (!provider) {
    log.error("trigger provider not configured", {
      triggerId: row.id,
      provider: resolved.target.provider,
    });
    await db("trigger_queue")
      .where("id", row.id)
      .update({
        status: "failed",
        processed_at: new Date().toISOString(),
        last_error: `Provider "${resolved.target.provider}" is not configured`,
      });
    return;
  }

  // Render trigger and create in-flight turn.
  const userMessage = renderTriggerAsUserMessage(trigger);
  const { turnId, createdAt } = await createInflightTurn(db, {
    conversationId: row.target_id,
    trigger,
    modelAlias: alias,
  });

  let turnSucceeded = false;
  const captureCtx = deps.capture ?? { enabled: false, dir: "" };
  let canonicalRequest: Awaited<ReturnType<typeof buildChatRequest>> | null = null;

  // Resolve dispatch locale and load the principal's contact bio.
  // The chat socket does both before calling buildChatRequest so chat
  // sees a localised system prompt + the operator-context bio block.
  // Trigger-driven dispatches (events, programs' conversations) need
  // the same, or they miss the bio and the locale hint the chat
  // socket has (M22a + M21 polish, 2026-04-25).
  const dispatchLocale = resolveLocale({
    conversationLocale: (conversation?.locale as string | null) ?? null,
    globalLocale: deps.defaultLocale,
  });
  // Resolve the conversation's peer contact — who the agent is actually
  // talking to. Post-M38 a conversation can be owned by any principal, so
  // the identity bio block, the roster's self-exclusion, and the
  // inter-agent block must all key off the PEER (`conversations.contact_id`),
  // not `deps.principalId` (the fixed operator principal). Sourcing the bio
  // from the operator made the agent assume every inbound message was from
  // the operator — emailing the wrong person and "not knowing who it was
  // talking to" on a teammate's thread. The peer's `is_agent` flag also
  // drives the inter-agent block (silence-is-acceptable, v0.32.1).
  const peerContactId = (conversation?.contact_id as string | null) ?? null;
  const peerContact = peerContactId ? await findContact(db, peerContactId) : null;
  const peerContactName = peerContact ? peerContact.display_name || null : null;
  const interAgentBlock = buildInterAgentBlock(peerContact);

  let contactBio: string | null = null;
  let addressBookRoster: string | null = null;
  if (deps.addressBookDir) {
    if (peerContact) {
      contactBio = await buildPeerIdentityBlock(peerContact, deps.addressBookDir, dispatchLocale);
    }
    // Roster of every OTHER contact — exclude the peer whose full bio is
    // already in context (keyed on the conversation's principal). Same JIT
    // regen path catches NULL'd headlines from agent tool mutations.
    addressBookRoster = await buildAddressBookRosterBlock({
      db,
      addressBookDir: deps.addressBookDir,
      aliases: deps.aliases,
      modelAlias: deps.consolidationConfig.modelAlias,
      currentPrincipalId: (conversation?.principal_id as string | null) ?? null,
    });
  }

  // Activity signal (M39): mark this turn in-flight for the whole dispatch
  // block; end() fires in the finally below so a thrown turn can't leave
  // the counter stuck "working".
  const turnHandle = deps.activityTracker?.beginTurn({
    flow: "conversation",
    model: alias,
    contact: peerContactName,
    trigger: row.kind as string,
    conversationId: row.target_id,
    turnId,
  });

  try {
    // Read the consolidation watermark so loadConversationHistory skips
    // turns that have already been folded into short-term memory. Without
    // this, every trigger-runner-driven dispatch (event handlers and
    // the like) re-sends the full conversation history on
    // every turn — burning tokens and eventually overflowing Claude's
    // 200K context window. The chat-socket path reads it the same way;
    // the two paths must stay in sync.
    const watermark = await getConversationWatermark(db, deps.strategyName, row.target_id);

    canonicalRequest = await buildChatRequest(
      {
        conversationId: row.target_id,
        userMessage,
        userMessageSentAt: createdAt,
        target: resolved.target,
        modelAlias: alias,
        tools: deps.getEnabledTools(),
        maxTokens: resolved.params.maxTokens ?? deps.defaultMaxTokens,
        temperature: resolved.params.temperature,
        topP: resolved.params.topP,
        helpersRoot: deps.helpersRoot,
        directoryHints: deps.directoryHints,
        contactBio: contactBio ?? undefined,
        addressBookRoster: addressBookRoster ?? undefined,
        interAgentBlock: interAgentBlock ?? undefined,
        consolidationWatermark: watermark,
        locale: dispatchLocale,
      },
      db,
      deps.memoryStrategy,
    );

    // Dispatch with tool execution loop (shared helper — M9.0). Without
    // this loop, `tool_use` blocks in the model's response would flow
    // through `completeTurn` unexecuted — the turn would appear to
    // succeed, but no tool would ever run and the model would never see
    // a `tool_result` to fold into a final answer.
    const modelModalities = await lookupTargetModalities(canonicalRequest.target);
    const { response, allContent, allToolResults, totalUsage } = await dispatchWithToolLoop(
      canonicalRequest,
      provider,
      {
        toolRegistry: deps.toolRegistry,
        flow: "conversation",
        toolContext: {
          env: config.env,
          flow: "conversation",
          db,
          principalId: conversationPrincipalId,
          conversation: { id: row.target_id, turnId },
          modelModalities,
        },
      },
    );

    // Store allContent (all rounds, including intermediate tool_use
    // blocks) rather than just the final response.content, so history
    // reconstruction produces the proper interleaved sequence — same
    // pattern as the chat socket uses at src/socket/server.ts. Store the
    // round-summed totalUsage too, so the turn row reflects the whole
    // turn's cost rather than just the final round.
    const storedResponse = { ...response, content: allContent, usage: totalUsage };
    await completeTurn(db, turnId, storedResponse, allToolResults);
    turnSucceeded = true;

    writeTriggerCapture(captureCtx, row.target_id, row.id, canonicalRequest, response);

    // Post-turn maintenance: compression sweep + auto-title +
    // consolidate-if-needed. Shared with the chat socket (M27.5) so
    // scheduler-dispatched turns get the same treatment. Fire-and-forget; a
    // top-level catch surfaces unexpected failures without holding
    // up the trigger_queue update below.
    const upkeep = runPostTurnMaintenance(
      {
        db,
        memoryStrategy: deps.memoryStrategy,
        aliases: deps.aliases,
        strategyName: deps.strategyName,
        shortTermDir: deps.shortTermDir,
        compressionSweepConfig: deps.compressionSweepConfig,
        consolidationConfig: deps.consolidationConfig,
        autoTitleConfig: deps.autoTitleConfig,
        catalogue: deps.catalogue,
      },
      row.target_id,
    ).catch((err) => {
      log.error("post-turn maintenance failed", {
        conversationId: row.target_id,
        triggerId: row.id,
        error: err,
      });
    });
    // Tracked so shutdown waits for it before closing the database.
    void deps.backgroundWork?.track(upkeep);

    // Mark trigger as done.
    await db("trigger_queue").where("id", row.id).update({
      status: "done",
      processed_at: new Date().toISOString(),
      resulting_turn_id: turnId,
    });

    log.info("trigger processed", {
      triggerId: row.id,
      kind: row.kind,
      turnId,
      provider: response.provider,
      model: response.model,
    });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    const msg = error.message;

    if (canonicalRequest) {
      writeTriggerCaptureError(captureCtx, row.target_id, row.id, canonicalRequest, err);
    }

    await failTurn(db, turnId, msg);

    // Decide: retry or terminal failure.
    const nextAttempts = row.attempts + 1;
    if (isRetryable(error) && nextAttempts < retryConfig.retryLimit) {
      const backoffMs = retryConfig.retryBackoffSeconds * 1000 * Math.pow(2, row.attempts);
      const notBefore = new Date(Date.now() + backoffMs).toISOString();

      await db("trigger_queue").where("id", row.id).update({
        status: "pending",
        attempts: nextAttempts,
        not_before: notBefore,
        last_error: msg,
      });

      log.warn("trigger dispatch failed, will retry", {
        triggerId: row.id,
        attempt: nextAttempts,
        retryAfter: notBefore,
        error: msg,
      });
    } else {
      await db("trigger_queue").where("id", row.id).update({
        status: "failed",
        processed_at: new Date().toISOString(),
        attempts: nextAttempts,
        last_error: msg,
      });

      log.error("trigger dispatch failed permanently", {
        triggerId: row.id,
        attempts: nextAttempts,
        error: msg,
      });
    }
  } finally {
    // Activity signal (M39): mark the turn done. Always runs, so the
    // in-flight counter (and the LEDs) can never get stuck "working".
    turnHandle?.end(turnSucceeded ? "completed" : "error");
  }
}
