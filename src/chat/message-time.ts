/**
 * Time awareness in conversations (M53).
 *
 * A chat has no clock of its own: without help, a message sent three days
 * after the last one looks the same to the model as one sent a minute
 * later. So every message from a trigger gets a small tag in front of it,
 * built from the turn's stored `created_at`:
 *
 *   <sent at="Fri 2026-10-09 10:15 BST" since_previous="3 days"/>
 *
 * The tag is rendered from stored data, never stamped at request time, so
 * replaying a message gives the same bytes every time and cache breakpoints
 * in the messages keep working. `since_previous` appears only when the gap
 * since the previous completed turn (of any kind) reaches the configured
 * threshold.
 */

import type { Knex } from "knex";
import { describeGap, formatMessageTime } from "../lib/local-time.js";
import type { CanonicalMessage, ResolvedTarget, TextBlock } from "../providers/types.js";

// The gap wording moved to src/lib/local-time.ts (M58) so tool results can
// share it; re-exported so callers of the M53 API keep working.
export { describeGap };

const MS_PER_MINUTE = 60_000;

/**
 * The fixed system sentence that explains the tags. Fixed text, so it
 * never disturbs the cached system prefix.
 */
export const MESSAGE_TIME_SYSTEM_TEXT = [
  "## Message times",
  "",
  'Each message you receive starts with a `<sent at="…"/>` tag: the local time it was sent. When a while has passed since the turn before, the tag also has `since_previous="…"`. Sycamore adds these tags; the person didn\'t write them.',
  "",
  "Use them to know today's date and how much time has passed: something you did in an earlier turn may have been days ago, not a moment ago. The newest message's time is close to now; `date_time` gives the exact time. Never write a `<sent>` tag in your own replies.",
].join("\n");

/**
 * Which model is answering, for the system prompt. The model rarely changes
 * within a conversation (only on `/model`), so it lives here rather than on
 * every message's `<sent>` tag. It costs nothing in caching: the prompt
 * cache is per model, so the text changes only when the cache would start
 * again anyway.
 */
export function renderModelSystemText(target: ResolvedTarget, alias: string | undefined): string {
  const via = alias === undefined ? "" : `, through the \`${alias}\` alias`;
  return [
    "## Model",
    "",
    `You are running on \`${target.model}\` from the \`${target.provider}\` provider${via}. Sycamore adds this line, and changes it when the model changes (the operator switches with \`/model\`).`,
  ].join("\n");
}

/**
 * The `<sent>` tag for a message sent at `sentAt`. `previousAt` is the
 * previous completed turn's `created_at`, or null when there isn't one.
 */
export function renderSentTag(
  sentAt: string,
  previousAt: string | null,
  sincePreviousMinutes: number,
): string {
  const at = formatMessageTime(sentAt);
  if (previousAt === null) return `<sent at="${at}"/>`;

  const gapMinutes = (Date.parse(sentAt) - Date.parse(previousAt)) / MS_PER_MINUTE;
  const isLongGap = gapMinutes >= sincePreviousMinutes;
  if (!isLongGap) return `<sent at="${at}"/>`;
  return `<sent at="${at}" since_previous="${describeGap(gapMinutes)}"/>`;
}

/**
 * Put a `<sent>` tag in front of a user message, as its own text block so
 * the person's words stay a block of their own.
 */
export function withSentTag(message: CanonicalMessage, tag: string): CanonicalMessage {
  const tagBlock: TextBlock = { type: "text", text: tag };
  if (typeof message.content === "string") {
    return { ...message, content: [tagBlock, { type: "text", text: message.content }] };
  }
  return { ...message, content: [tagBlock, ...message.content] };
}

/**
 * `created_at` of the last completed turn in a conversation, optionally
 * only among turns at or below `atOrBeforeSequence`. Null when there's none.
 */
export async function findPreviousTurnTime(
  db: Knex,
  conversationId: string,
  atOrBeforeSequence?: number,
): Promise<string | null> {
  const query = db("turns")
    .where("conversation_id", conversationId)
    .whereNotNull("completed_at")
    .orderBy("sequence", "desc")
    .first("created_at");
  if (atOrBeforeSequence !== undefined) query.where("sequence", "<=", atOrBeforeSequence);
  const row = (await query) as { created_at: string } | undefined;
  return row?.created_at ?? null;
}
