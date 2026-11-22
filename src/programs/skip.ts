/**
 * Program skip rules (M50.1).
 *
 * A skip rule is a cheap, deterministic check made before a program run is
 * dispatched: if it says there's nothing to do, the executor records a
 * `skipped` run and reschedules, without calling the model. An empty run
 * costs nothing that way. On Coop's first live monologue run, a reflection
 * with no notes still sent ~17.5k input tokens to write "nothing new".
 *
 * Skip rules apply to every schedule kind, not only daydreams. The one rule
 * today is `skip_when_no_notes`. Helper prechecks (an operator helper whose
 * exit code says "there's work") are planned alongside the social network.
 */

import type { Knex } from "knex";
import { countPendingNotes } from "../monologue/notes.js";
import type { Program } from "./types.js";

/** Why a run was skipped, recorded as the skipped run's summary. */
export const SKIP_REASONS = {
  NO_UNREAD_NOTES: "skipped: no unread notes",
} as const;

export type SkipDecision = { skip: false } | { skip: true; reason: string };

/**
 * The effective `skip_when_no_notes` for a program. An explicit per-program
 * value wins; otherwise the default follows the conversation mode: on for a
 * monologue program (reflecting on no notes is waste), off otherwise.
 */
export function resolveSkipWhenNoNotes(
  program: Pick<Program, "skipWhenNoNotes" | "conversationMode">,
): boolean {
  if (program.skipWhenNoNotes !== null) return program.skipWhenNoNotes;
  return program.conversationMode === "monologue";
}

/** Decide whether a program's run should be skipped, before anything is dispatched. */
export async function evaluateSkip(
  db: Knex,
  program: Pick<Program, "skipWhenNoNotes" | "conversationMode">,
): Promise<SkipDecision> {
  if (!resolveSkipWhenNoNotes(program)) return { skip: false };

  const pendingNotes = await countPendingNotes(db);
  const hasNoNotes = pendingNotes === 0;
  if (hasNoNotes) return { skip: true, reason: SKIP_REASONS.NO_UNREAD_NOTES };
  return { skip: false };
}
