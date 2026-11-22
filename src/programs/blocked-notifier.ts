/**
 * Owner notification for auto-blocked programs.
 *
 * When the executor blocks a program (it hit its tool-round cap and can't
 * finish in budget), the owner needs to hear about it the way a Linux crontab
 * user would get an email — otherwise the program sits blocked silently. This
 * builds the `notifyOwnerBlocked` function the executor calls.
 *
 * Mechanism: land a plain assistant notice as a turn in the owner's most-recent
 * active conversation (any surface), then, if a forward hook is wired, push it
 * out. Nothing wires one today: the WhatsApp bridge did until WhatsApp was
 * removed, and the planned push channel to the operator will. If the owner has
 * no active conversation to land on, we log and skip: the `blocked` status + the
 * WARN log are still there for `program list` / journalctl.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import type { CanonicalResponse } from "../providers/types.js";
import type { ProgramTrigger } from "../chat/triggers.js";
import { CONVERSATION_ORIGIN, completeTurn, createInflightTurn } from "../chat/turn-manager.js";
import type { BlockReason } from "./executor.js";
import { PROGRAM_ITERATION_MAX_TOOL_ROUNDS, type Program } from "./types.js";

export interface BlockedNotifierDeps {
  db: Knex;
  /**
   * Push a freshly-landed notice turn out to the owner (the seam for the
   * planned push channel). Optional — when absent, the notice still lands as a
   * turn visible on next open. Must not throw; the notifier guards it.
   */
  forwardTurn?: (conversationId: string, turnId: string) => Promise<void>;
  /** Clock, injectable for deterministic tests. */
  now?: () => string;
}

/** Human-readable notice body for each block reason. */
function noticeText(program: Program, reason: BlockReason): string {
  switch (reason) {
    case "tool_round_cap": {
      const cap = program.maxToolRounds ?? PROGRAM_ITERATION_MAX_TOOL_ROUNDS;
      return (
        `⚠ Program "${program.name}" was auto-blocked. An iteration hit its tool-round cap ` +
        `(${cap}) before it could finish, so it was stopped to avoid re-running — and re-billing — ` +
        `the same unfinished work every cycle. Raise its max_tool_rounds (or narrow the per-run ` +
        `scope), then resume it. It stays paused until you do.`
      );
    }
  }
}

/**
 * Build the executor's `notifyOwnerBlocked` hook. Returns a function that lands
 * a notice in the owner's most-recent active conversation and best-effort
 * forwards it. Never throws — a notification is not worth crashing an executor
 * tick over; failures are logged.
 */
export function buildBlockedNotifier(
  deps: BlockedNotifierDeps,
): (program: Program, reason: BlockReason) => Promise<void> {
  const clock = deps.now ?? (() => new Date().toISOString());

  return async function notifyOwnerBlocked(program: Program, reason: BlockReason): Promise<void> {
    // Most-recent active conversation for the owner, any surface.
    const recent = (await deps
      .db("conversations")
      .where("principal_id", program.ownerPrincipalId)
      .where("status", "active")
      // Never the inner monologue (M50): nobody reads it, and nothing but a
      // monologue program may write into it.
      .whereNot("origin", CONVERSATION_ORIGIN.monologue)
      .orderBy("updated_at", "desc")
      .first("id")) as { id: string } | undefined;

    if (!recent) {
      log.warn("program: no active conversation to notify owner of block — skipping notice", {
        programId: program.id,
        name: program.name,
        ownerPrincipalId: program.ownerPrincipalId,
      });
      return;
    }

    const conversationId = recent.id;
    const trigger: ProgramTrigger = {
      kind: "program",
      programName: program.name,
      programId: program.id,
      firedAt: clock(),
      prompt: `[auto-block notice for program ${program.name}]`,
      deliveryMode: "auto",
      modelAlias: program.modelAlias,
    };

    const { turnId } = await createInflightTurn(deps.db, {
      conversationId,
      trigger,
      modelAlias: program.modelAlias,
    });

    const response: CanonicalResponse = {
      content: [{ type: "text", text: noticeText(program, reason) }],
      stopReason: "end_turn",
      usage: { inputTokens: 0, outputTokens: 0 },
      model: "system",
      provider: "system",
    };
    await completeTurn(deps.db, turnId, response);

    log.info("program: landed owner block-notice", {
      programId: program.id,
      name: program.name,
      conversationId,
      turnId,
    });

    if (!deps.forwardTurn) return;
    try {
      await deps.forwardTurn(conversationId, turnId);
    } catch (err) {
      log.error("program: forwarding owner block-notice failed", {
        programId: program.id,
        conversationId,
        turnId,
        error: err,
      });
    }
  };
}
