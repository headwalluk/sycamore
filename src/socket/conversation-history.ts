/**
 * Display projection of conversation turns, for the chat-socket protocol's
 * history/list capabilities (protocol v2). A client seeds its UI on connect by
 * fetching pages of historic messages, and browses/switches via the
 * conversation list.
 *
 * This is deliberately NOT `request-builder.ts`'s `loadConversationHistory`,
 * which is provider-shaped (interleaves tool_use/tool_result, repairs orphans,
 * prefers the compressed `*_summary` columns). For *display* we want fidelity:
 * the RAW stored blocks — what was actually said — paged for scrollback. Raw
 * columns are retained after compression (the sweep only writes the summary
 * shadow columns), so reading them is safe.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import type { ContentBlock } from "../providers/types.js";
import type { Trigger } from "../chat/triggers.js";
import { CONVERSATION_ORIGIN } from "../chat/turn-manager.js";
import { listAttachmentsForTurns } from "../attachments/store.js";
import type { HistoryRecord, ConversationSummary } from "./types.js";

/** Paging bounds for a history fetch (turns per page). */
export const HISTORY_PAGING = {
  DEFAULT_LIMIT: 50,
  MAX_LIMIT: 200,
} as const;

/** Paging bounds for a conversation list. */
export const CONVERSATIONS_PAGING = {
  DEFAULT_LIMIT: 50,
  MAX_LIMIT: 200,
} as const;

function clampLimit(requested: number | undefined, fallback: number, max: number): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.min(Math.floor(requested), max);
}

interface TurnRow {
  id: string;
  sequence: number;
  created_at: string;
  trigger_kind: string;
  trigger: string;
  assistant_blocks: string;
  model: string | null;
  provider_name: string | null;
}

/**
 * Expand one turn into display records: an optional user message (human
 * triggers only) followed by the assistant reply. The assistant content is the
 * raw stored blocks (text + any tool_use), mirroring the live `response.content`
 * — tool *results* aren't surfaced as messages, the same as the live flow.
 */
function turnToRecords(turn: TurnRow): HistoryRecord[] {
  const records: HistoryRecord[] = [];

  if (turn.trigger_kind === "human") {
    const trigger = JSON.parse(turn.trigger) as Trigger;
    if (trigger.kind === "human") {
      const content: ContentBlock[] = [{ type: "text", text: trigger.text }];
      if (trigger.contentBlocks && trigger.contentBlocks.length > 0) {
        content.push(...trigger.contentBlocks);
      }
      records.push({
        role: "user",
        content,
        sequence: turn.sequence,
        turn_id: turn.id,
        created_at: turn.created_at,
      });
    }
  }

  const assistantContent = JSON.parse(turn.assistant_blocks) as ContentBlock[];
  records.push({
    role: "assistant",
    content: assistantContent,
    sequence: turn.sequence,
    turn_id: turn.id,
    created_at: turn.created_at,
    ...(turn.model ? { model: turn.model } : {}),
    ...(turn.provider_name ? { provider: turn.provider_name } : {}),
  });

  return records;
}

export interface DisplayHistoryPage {
  messages: HistoryRecord[];
  hasMore: boolean;
  oldestSequence: number | null;
}

/**
 * Load a page of display messages for a conversation. Fetches the newest turns
 * first by `sequence` (older than `beforeSequence` when paging up), then
 * returns them oldest-first within the page so a client prepends older pages
 * above what it already has. Only completed turns are included.
 */
export async function loadDisplayHistory(
  db: Knex,
  conversationId: string,
  opts: { beforeSequence?: number; limit?: number; includeAttachments?: boolean } = {},
): Promise<DisplayHistoryPage> {
  const limit = clampLimit(opts.limit, HISTORY_PAGING.DEFAULT_LIMIT, HISTORY_PAGING.MAX_LIMIT);

  let query = db("turns").where("conversation_id", conversationId).whereNotNull("completed_at");
  if (opts.beforeSequence !== undefined) {
    query = query.where("sequence", "<", opts.beforeSequence);
  }
  // Newest-first, with one extra row to detect whether an older page exists.
  const rows = (await query
    .orderBy("sequence", "desc")
    .limit(limit + 1)
    .select(
      "id",
      "sequence",
      "created_at",
      "trigger_kind",
      "trigger",
      "assistant_blocks",
      "model",
      "provider_name",
    )) as TurnRow[];

  const hasMore = rows.length > limit;
  const pageTurns = rows.slice(0, limit); // drop the probe row
  const oldestSequence = pageTurns.length > 0 ? pageTurns[pageTurns.length - 1].sequence : null;

  const messages: HistoryRecord[] = [];
  for (const turn of pageTurns.reverse()) {
    messages.push(...turnToRecords(turn));
  }

  // M59: list each turn's attachments on its assistant record.
  if (opts.includeAttachments === true) {
    const byTurn = await listAttachmentsForTurns(
      db,
      pageTurns.map((turn) => turn.id),
    );
    for (const record of messages) {
      const attachments = byTurn.get(record.turn_id);
      if (record.role === "assistant" && attachments !== undefined) {
        record.attachments = attachments;
      }
    }
  }

  return { messages, hasMore, oldestSequence };
}

export interface ConversationsPage {
  conversations: ConversationSummary[];
  hasMore: boolean;
}

interface ConversationListRow {
  id: string;
  title: string | null;
  updated_at: string;
  model_alias: string;
  metadata: string | null;
}

/**
 * Whether a conversation is a program's ephemeral iteration thread — the
 * `(program)` conversations each program run creates, tagged
 * `metadata.source = "program"` by `src/programs/run-iteration.ts`. Metadata
 * is opaque JSON text (we can't filter it in portable SQL — see
 * `src/programs/housekeeping.ts`), so we parse and inspect it in JS. A parse
 * failure is treated as "not a program" so a corrupt row is never silently
 * hidden from the switcher; the failure is logged, not swallowed.
 */
function isProgramConversation(metadataJson: string | null, conversationId: string): boolean {
  if (metadataJson === null) return false;
  let meta: unknown;
  try {
    meta = JSON.parse(metadataJson);
  } catch (err) {
    log.warn("conversation list: skipping unparseable metadata, treating as non-program", {
      conversationId,
      error: err,
    });
    return false;
  }
  return (
    typeof meta === "object" &&
    meta !== null &&
    (meta as Record<string, unknown>).source === "program"
  );
}

/**
 * List a contact's active conversations, newest-first by `updated_at`. Scoped
 * to `contactId` so a caller only ever sees their own conversations — across
 * every surface that created them. `beforeUpdatedAt` is the page cursor.
 *
 * When `includePrograms` is false (the default for the human switcher — see
 * `[chat].show_program_conversations`), program iteration threads are filtered
 * out. Because that filter runs in JS on opaque metadata, a single DB page can
 * come back mostly-hidden, so we over-fetch in batches — advancing the cursor
 * past every raw row we've inspected — until we have a full visible page or the
 * source is exhausted. With `includePrograms` true nothing is filtered and the
 * loop settles after a single query, identical to the unfiltered path.
 *
 * `includeMonologues` (default false; see `[chat].show_monologue_conversations`)
 * adds the agent's inner monologue conversations, which have no contact.
 */
export async function listConversationsForContact(
  db: Knex,
  contactId: string,
  opts: {
    beforeUpdatedAt?: string;
    limit?: number;
    includePrograms?: boolean;
    includeMonologues?: boolean;
  } = {},
): Promise<ConversationsPage> {
  const limit = clampLimit(
    opts.limit,
    CONVERSATIONS_PAGING.DEFAULT_LIMIT,
    CONVERSATIONS_PAGING.MAX_LIMIT,
  );
  const includePrograms = opts.includePrograms ?? true;
  const includeMonologues = opts.includeMonologues ?? false;

  // One extra visible row tells us whether an older page exists.
  const wanted = limit + 1;
  // Filtering can discard most of a batch, so pull a wider batch when hiding
  // programs to keep the round-trip count down; unfiltered, a single `wanted`
  // batch is exact.
  const batchSize = includePrograms ? wanted : Math.min(CONVERSATIONS_PAGING.MAX_LIMIT, wanted * 4);

  const visible: ConversationListRow[] = [];
  let cursor = opts.beforeUpdatedAt;
  let exhausted = false;

  while (visible.length < wanted && !exhausted) {
    // The inner monologue (M50) has no contact, so it's listed by origin, and
    // in any status: a closed monologue is still worth reading.
    let query = db("conversations").where((scope) => {
      scope.where("contact_id", contactId).where("status", "active");
      if (includeMonologues) {
        scope.orWhere("origin", CONVERSATION_ORIGIN.monologue);
      }
    });
    if (cursor !== undefined) {
      query = query.where("updated_at", "<", cursor);
    }
    const rows = (await query
      .orderBy("updated_at", "desc")
      .limit(batchSize)
      .select("id", "title", "updated_at", "model_alias", "metadata")) as ConversationListRow[];

    if (rows.length < batchSize) exhausted = true;
    if (rows.length === 0) break;

    for (const row of rows) {
      if (!includePrograms && isProgramConversation(row.metadata, row.id)) continue;
      visible.push(row);
    }
    // Advance past the oldest raw row we've seen, program or not.
    cursor = rows[rows.length - 1].updated_at;
  }

  const hasMore = visible.length > limit;
  const page = visible.slice(0, limit);

  // Turn counts for the page in one grouped query.
  const ids = page.map((c) => c.id);
  const counts = new Map<string, number>();
  if (ids.length > 0) {
    const countRows = (await db("turns")
      .whereIn("conversation_id", ids)
      .whereNotNull("completed_at")
      .groupBy("conversation_id")
      .select("conversation_id")
      .count({ n: "*" })) as Array<{ conversation_id: string; n: number | string }>;
    for (const r of countRows) counts.set(r.conversation_id, Number(r.n));
  }

  const conversations: ConversationSummary[] = page.map((c) => ({
    id: c.id,
    title: c.title,
    updated_at: c.updated_at,
    model_alias: c.model_alias,
    turn_count: counts.get(c.id) ?? 0,
  }));

  return { conversations, hasMore };
}
