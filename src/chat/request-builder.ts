/**
 * Flow A — Chat request builder.
 *
 * Assembles a CanonicalRequest from:
 *   1. Memory tiers (SOUL.md + long-term + short-term) via the active strategy
 *   2. Conversation history (prior turns from DB)
 *   3. The new trigger rendered as a user message
 *   4. Enabled tool schemas from the registry
 *   5. Resolved model alias → provider/model target
 *
 * See docs/memory.md.
 */

import type { Knex } from "knex";
import { config } from "../config/index.js";
import { log } from "../lib/log.js";
import { buildLocaleHintText } from "../locale/index.js";
import { appendHelperBlocks } from "../helpers/index.js";
import { appendDirectoryHintsBlock, type DirectoryHintInputs } from "../lib/directory-hints.js";
import { appendContextTocBlocks } from "../lib/context-toc.js";
import type { MemoryStrategy } from "../memory/types.js";
import { CONVERSATION_ORIGIN } from "./turn-manager.js";
import { renderTriggerAsUserMessage, type Trigger } from "./triggers.js";
import {
  findPreviousTurnTime,
  MESSAGE_TIME_SYSTEM_TEXT,
  renderModelSystemText,
  renderSentTag,
  withSentTag,
} from "./message-time.js";
import type {
  CanonicalMessage,
  CanonicalRequest,
  CanonicalToolDef,
  ContentBlock,
  ResolvedTarget,
  SystemBlock,
  TextBlock,
  ToolUseBlock,
} from "../providers/types.js";
import { markLastToolForCache } from "../providers/cache-control.js";
import type { MemoryBlock } from "../memory/types.js";

// ── Types ────────────────────────────────────────────────��────────

export interface ChatRequestInput {
  /** Conversation ID to load history from. Null for a new conversation. */
  conversationId: string | null;

  /** The new user message (already rendered from a trigger). */
  userMessage: CanonicalMessage;

  /**
   * The new message's turn `created_at` (from `createInflightTurn`). The
   * message's `<sent>` tag (M53) is rendered from it, so the tag is the
   * same now as when the turn is replayed from history later.
   */
  userMessageSentAt: string;

  /** Resolved provider/model target. */
  target: ResolvedTarget;

  /** The alias `target` was resolved from, named alongside it in the system prompt. */
  modelAlias?: string;

  /** Enabled tool definitions. */
  tools: CanonicalToolDef[];

  /** Generation parameters. */
  maxTokens: number;
  temperature?: number;
  topP?: number;

  /** Optional contact bio content to inject into system context. */
  contactBio?: string;

  /**
   * Optional address-book roster block to inject after the principal
   * bio. Pre-built by the caller (chat socket / trigger runner) via
   * `buildAddressBookRosterBlock` so the assembly here stays
   * synchronous-ish and `buildChatRequest` doesn't need to know about
   * `aliases` / `addressBookDir` / the JIT regen path. Absent → no
   * roster block emitted (tests, surfaces that haven't been wired yet).
   */
  addressBookRoster?: string;

  /**
   * Optional inter-agent system block. Set by the trigger-runner when
   * the conversation's peer contact is flagged as another autonomous
   * agent (`metadata.is_agent === true`). Tells the receiving LLM that
   * silence is acceptable when the conversation has wound down — first
   * line of defence against the agent-to-agent politeness spiral.
   * Absent → no block emitted (peer is a human, or the flag isn't set).
   */
  interAgentBlock?: string;

  /**
   * Consolidation watermark: only load turns with sequence > this value.
   * Turns at or below the watermark have been consolidated into short-term
   * memory. Default 0 (load all turns).
   */
  consolidationWatermark?: number;

  /**
   * Resolved BCP-47 locale for this dispatch, walked through the
   * task → conversation → global → host OS → hard-fallback chain by
   * the caller. When set, a one-line locale hint is appended to the
   * system prompt so the model produces responses in the appropriate
   * language. Absent → no hint block emitted (pre-M22a callers).
   */
  locale?: string;

  /**
   * Absolute path to the operator's helpers root (resolved from
   * `[directories].helpers`). When provided, the builder scans it
   * and injects the "Available helpers" system block; the static
   * "Helper authoring guide" is always injected regardless. Absent
   * (e.g. in tests) disables helper scanning — authoring guide is
   * still emitted (M31.1).
   */
  helpersRoot?: string;

  /**
   * Conventional locations on this host (Projects, Documents, …) +
   * a pointer at `~/.sycamore/`. Rendered as a single system block
   * so the agent has a default for "draft a letter and email it to
   * me"-style requests. Optional — tests typically omit it.
   * See `src/lib/directory-hints.ts`.
   */
  directoryHints?: DirectoryHintInputs;
}

// ── History loading ───────────────────────────────────────────────

/**
 * Load conversation history from the database as canonical messages.
 * Returns turns in sequence order. Only completed turns are included —
 * in-flight turns (completed_at IS NULL) are excluded.
 *
 * @param afterSequence — only load turns with sequence > this value.
 *   Used by the consolidation system: turns at or below the watermark
 *   have been consolidated into short-term memory and should not be
 *   loaded into messages[].
 *
 * Every replayed user message starts with its `<sent>` tag (M53), from the
 * turn's `created_at`. The gap is measured from the previous completed turn
 * of any kind, including one already consolidated below the watermark.
 */
export async function loadConversationHistory(
  db: Knex,
  conversationId: string,
  afterSequence: number = 0,
  opts: { replayProgramTriggers?: boolean } = {},
): Promise<CanonicalMessage[]> {
  const turns = await db("turns")
    .where("conversation_id", conversationId)
    .where("sequence", ">", afterSequence)
    .whereNotNull("completed_at")
    .orderBy("sequence", "asc");

  const messages: CanonicalMessage[] = [];
  const sincePreviousMinutes = config.messageTime.sincePreviousMinutes;
  let previousTurnAt =
    afterSequence > 0 ? await findPreviousTurnTime(db, conversationId, afterSequence) : null;

  for (const turn of turns) {
    const turnAt = turn.created_at as string;
    const sentTag = renderSentTag(turnAt, previousTurnAt, sincePreviousMinutes);
    previousTurnAt = turnAt;

    // Shadow-column summaries take precedence over raw values.
    const triggerSummary = turn.trigger_summary as string | null;
    const assistantSummary = turn.assistant_blocks_summary as string | null;
    const toolResultsSummary = turn.tool_results_summary as string | null;

    // ── User side ──────────────────────────────────────────
    if (triggerSummary !== null) {
      messages.push(withSentTag({ role: "user", content: triggerSummary }, sentTag));
    } else {
      const trigger = JSON.parse(turn.trigger as string) as Trigger;
      // Human triggers route through the canonical renderer so any
      // M33.8b contentBlocks are reconstructed into the message.
      // Non-human triggers (cron / event / task_report) historically
      // contributed no reconstructed user message here — preserved
      // verbatim; changing it would be a wider commit than M33.8b.
      if (trigger.kind === "human") {
        const hasBlocks = trigger.contentBlocks !== undefined && trigger.contentBlocks.length > 0;
        if (trigger.text.length > 0 || hasBlocks) {
          messages.push(withSentTag(renderTriggerAsUserMessage(trigger), sentTag));
        }
      }
      // The inner monologue (M50) is made entirely of program turns. Without
      // their prompts (which carry the notes) its history would be a run of
      // replies to nothing, so a monologue replays them.
      if (trigger.kind === "program" && opts.replayProgramTriggers === true) {
        messages.push(withSentTag(renderTriggerAsUserMessage(trigger), sentTag));
      }
    }

    // ── Assistant side ─────────────────────────────────────
    // If both assistant and tool-results are summarised, collapse the
    // whole tool loop into a single assistant text block. This is the
    // common case for heavy tool use: the summariser has already told
    // the model what tools ran and what they returned.
    if (assistantSummary !== null && toolResultsSummary !== null) {
      messages.push({
        role: "assistant",
        content: [
          {
            type: "text",
            text: `${assistantSummary}\n\nTool results:\n${toolResultsSummary}`,
          },
        ],
      });
      continue;
    }

    const assistantBlocks = JSON.parse(turn.assistant_blocks as string) as ContentBlock[];
    const toolResults = JSON.parse(turn.tool_results as string) as ContentBlock[];

    // Orphan detection runs unconditionally. A `tool_use` block whose
    // id has no matching `tool_result` is invalid for strict providers
    // (Anthropic direct) on replay. Two failure modes produce orphans:
    //
    //   - Partial: some tool_uses in the turn matched tool_results,
    //     some didn't. The legacy healer at this site already covered
    //     this case via the `toolResults.length > 0` branch.
    //   - Full: tool execution crashed before any tool_result was
    //     persisted, so the turn has tool_use blocks but
    //     `tool_results = []`. The legacy healer skipped this entirely
    //     and the bottom branch happily emitted the orphan tool_use,
    //     which the provider then rejected at the next request.
    //
    // M9.16.3 unifies both: detect orphans up-front, drop them from
    // the in-memory reconstruction, persist a durable summary to
    // `assistant_blocks_summary` / `tool_results_summary` so future
    // reconstructions hit the summary precedence path (line ~156/169)
    // and never re-derive, and append a self-describing heal note as
    // a synthetic assistant text block. The model sees the note in
    // its conversation history and naturally surfaces it to the
    // operator on its next reply.
    const resultIds = new Set(
      toolResults
        .filter(
          (r): r is { type: "tool_result"; tool_use_id: string } & ContentBlock =>
            r.type === "tool_result",
        )
        .map((r) => r.tool_use_id),
    );
    const allToolUse = assistantBlocks.filter((b): b is ToolUseBlock => b.type === "tool_use");
    const matchedToolUse = allToolUse.filter((b) => resultIds.has(b.id));
    const orphans = allToolUse.filter((b) => !resultIds.has(b.id));
    const textBlocks = assistantBlocks.filter((b): b is TextBlock => b.type === "text");

    let healNote: string | null = null;
    if (orphans.length > 0) {
      healNote = buildOrphanHealNote(orphans);
      log.warn("loadConversationHistory: healing turn with orphan tool_use blocks", {
        turnId: turn.id,
        orphanIds: orphans.map((o) => o.id),
        orphanCount: orphans.length,
        hadToolResults: toolResults.length > 0,
      });
      // Persist a durable heal so the next reconstruction hits the
      // summary precedence path on lines ~156/169 instead of re-running
      // the orphan detection. Idempotent: a second healer pass on an
      // already-healed turn would short-circuit before reaching here
      // because both summary columns are populated.
      await db("turns").where("id", turn.id).update({
        assistant_blocks_summary: healNote,
        tool_results_summary: "[Elided: tool execution did not complete.]",
      });
    }

    if (matchedToolUse.length > 0) {
      // Surviving interleaved sequence:
      //   assistant: [matched tool_use blocks]
      //   user: [matched tool_result blocks]
      //   assistant: [text blocks (+ heal note if any)]
      messages.push({ role: "assistant", content: matchedToolUse });

      const matchedIds = new Set(matchedToolUse.map((b) => b.id));
      const matchedResults: ContentBlock[] = toolResults.filter(
        (r) => r.type === "tool_result" && matchedIds.has(r.tool_use_id),
      );

      if (toolResultsSummary !== null) {
        const rewritten: ContentBlock[] = matchedResults.map((r) =>
          r.type === "tool_result" ? { ...r, content: toolResultsSummary } : r,
        );
        messages.push({ role: "user", content: rewritten });
      } else {
        messages.push({ role: "user", content: matchedResults });
      }

      if (assistantSummary !== null) {
        messages.push({ role: "assistant", content: [{ type: "text", text: assistantSummary }] });
      } else {
        const finalBlocks: ContentBlock[] = healNote
          ? [...textBlocks, { type: "text", text: healNote }]
          : textBlocks;
        if (finalBlocks.length > 0) {
          messages.push({ role: "assistant", content: finalBlocks });
        }
      }
    } else if (assistantSummary !== null) {
      messages.push({ role: "assistant", content: [{ type: "text", text: assistantSummary }] });
    } else {
      // No surviving tool_use — either no tools were called or every
      // one was orphaned. Emit text blocks plus the heal note (if any).
      const finalBlocks: ContentBlock[] = healNote
        ? [...textBlocks, { type: "text", text: healNote }]
        : textBlocks;
      if (finalBlocks.length > 0) {
        messages.push({ role: "assistant", content: finalBlocks });
      }
    }
  }

  return messages;
}

/**
 * Compose the operator-facing heal note that replaces (or accompanies)
 * the assistant's text blocks for a turn with orphaned tool_use blocks.
 *
 * The note is phrased as if the assistant itself is reporting the
 * failure — first person, matter-of-fact — so the model picks it up
 * as its own historical statement and naturally surfaces it on the
 * next operator reply.
 */
function buildOrphanHealNote(orphans: ToolUseBlock[]): string {
  const names = [...new Set(orphans.map((o) => o.name))];
  const nameList = names.map((n) => `\`${n}\``).join(", ");
  if (orphans.length === 1) {
    return `(Note: an earlier call to the ${nameList} tool didn't complete — no result came back. Carrying on without it.)`;
  }
  return `(Note: ${orphans.length} earlier tool calls (${nameList}) didn't complete — no results came back. Carrying on without them.)`;
}

// ── Memory → system blocks ────────────────────────────────────────

function memoryBlocksToSystem(blocks: MemoryBlock[]): SystemBlock[] {
  return blocks.map((b) => ({
    text: b.content,
    ...(b.cacheHint === "ephemeral" && { cacheControl: "ephemeral" as const }),
  }));
}

// ── Builder ─────────────────────────────────���─────────────────────

export async function buildChatRequest(
  input: ChatRequestInput,
  db: Knex,
  memoryStrategy: MemoryStrategy,
): Promise<CanonicalRequest> {
  // 1. Assemble memory into system blocks. Pass the conversation's
  //    contact_id so the standard-2026-04 strategy (M27.6) reads the
  //    matching short-term subdir. Undefined for brand-new conversations
  //    that don't exist yet (the first turn creates the row); those
  //    flows inject a grandfathered / empty short-term block until the
  //    per-contact subdir starts accumulating content.
  //    The inner monologue (M50) reads its own `self` bucket instead.
  let contactId: string | undefined;
  let isMonologue = false;
  if (input.conversationId) {
    const row = (await db("conversations")
      .where("id", input.conversationId)
      .first("contact_id", "origin")) as
      { contact_id: string | null; origin: string | null } | undefined;
    contactId = row?.contact_id ?? undefined;
    isMonologue = row?.origin === CONVERSATION_ORIGIN.monologue;
  }
  const memoryBlocks = await memoryStrategy.assembleContext({
    flow: "chat",
    contactId,
    self: isMonologue,
  });
  const system = memoryBlocksToSystem(memoryBlocks);

  // 1a'. Inject TOC context blocks (M45) — for each configured directory with
  //      a TOC.md, an awareness index the agent can file_read into. Sits with
  //      the stable memory tiers (ephemeral-cached); no-op unless
  //      [context_toc].dirs is set.
  appendContextTocBlocks(system);

  // 1b. Inject principal's contact bio if available.
  if (input.contactBio) {
    system.push({ text: input.contactBio });
  }

  // 1b'. Inject address-book roster if the caller built one. Lives
  //      after the bio (the principal is the centre of the agent's
  //      attention) but before helpers / directory hints (which are
  //      capability blocks rather than people).
  if (input.addressBookRoster) {
    system.push({ text: input.addressBookRoster });
  }

  // 1b''. Inject inter-agent block when the peer is another agent.
  //       Sits between roster and capability blocks so the "silence
  //       is fine" rule lands close to the people-context blocks it
  //       relates to.
  if (input.interAgentBlock) {
    system.push({ text: input.interAgentBlock });
  }

  // 1c. Inject helpers blocks (M31.1) — authoring guide (always)
  //     and the per-request "Available helpers" inventory (when
  //     the operator has ≥1 helper on disk). Placed after memory +
  //     bio so the stable / cacheable context blocks cluster at
  //     the start of system[] and volatile trailing content
  //     (locale, task context, runbook) stays at the end.
  await appendHelperBlocks(system, input.helpersRoot);
  appendDirectoryHintsBlock(system, input.directoryHints);

  // 1c'. Explain the `<sent>` tags on messages (M53). Fixed text, so the
  //      cached system prefix is unaffected.
  system.push({ text: MESSAGE_TIME_SYSTEM_TEXT });

  // 1c''. Say which model is answering, so the agent can tell the operator
  //       (it can't see the API's model field). Changes only with the model.
  system.push({ text: renderModelSystemText(input.target, input.modelAlias) });

  // 1d. Inject the locale hint so the model picks the right language
  //     for user-facing content (M22a.6).
  if (input.locale) {
    system.push({ text: buildLocaleHintText(input.locale) });
  }

  // 2. Load conversation history (empty for new conversations).
  //    Respects consolidation watermark — turns at or below the watermark
  //    have been consolidated into short-term memory and are skipped.
  const history = input.conversationId
    ? await loadConversationHistory(db, input.conversationId, input.consolidationWatermark ?? 0, {
        replayProgramTriggers: isMonologue,
      })
    : [];

  // 3. Append the new user message, with its `<sent>` tag (M53). Its gap
  //    is from the last completed turn, as it will be when it's replayed.
  const previousTurnAt = input.conversationId
    ? await findPreviousTurnTime(db, input.conversationId)
    : null;
  const sentTag = renderSentTag(
    input.userMessageSentAt,
    previousTurnAt,
    config.messageTime.sincePreviousMinutes,
  );
  const messages: CanonicalMessage[] = [...history, withSentTag(input.userMessage, sentTag)];

  return {
    target: input.target,
    system,
    messages,
    tools: markLastToolForCache(input.tools),
    maxTokens: input.maxTokens,
    temperature: input.temperature,
    topP: input.topP,
  };
}
