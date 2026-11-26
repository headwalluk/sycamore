/**
 * Trigger rendering.
 *
 * Converts each trigger kind into a user message suitable for inclusion
 * in a conversation's message array. The model sees triggers as user
 * messages, not as a special protocol — this keeps the request shape
 * simple and the model's reasoning natural.
 */

import type { CanonicalMessage, ContentBlock } from "../providers/types.js";

// ── Trigger types ─────────────────────────────────────────────────

export interface HumanTrigger {
  kind: "human";
  text: string;
  /**
   * M33.8b: optional rich-content overlay carrying media blocks (image
   * blocks today, future media as the canonical types extend). The
   * `text` field stays load-bearing — it's the operator's words. When
   * `contentBlocks` is non-empty, the renderer produces the array form
   * `[TextBlock(text), ...contentBlocks]`; when absent or empty, the
   * renderer falls back to plain-string content. The split keeps
   * text-only consumers (titling, dream summarisation prose) reading
   * `trigger.text` unchanged.
   */
  contentBlocks?: ContentBlock[];
  /**
   * M55: the waiting-file note, when uploaded files in this conversation
   * haven't been filed yet. Added by the daemon, not written by the person,
   * so it's kept apart from `text`: display history and titling never show
   * it. Rendered as its own text block after the person's words. See
   * `src/uploads/note.ts`.
   */
  fileNote?: string;
  /**
   * Input forms: what a submitted form brought back, or that a form expired unanswered. Added by
   * the daemon, kept apart from `text` like `fileNote`, so history and titling never show it.
   * Never holds a secret's value. See `src/forms/note.ts`.
   */
  formNote?: string;
}

export interface CronTrigger {
  kind: "cron";
  cronName: string;
  cronJobId: string;
  firedAt: string;
  /** Conversational mode: the prompt template rendered into the trigger content. */
  prompt?: string;
  /**
   * M14.6.9: per-firing copy of the cron's `delivery_mode`. The
   * WhatsApp bridge read it to skip auto-forwarding "silent" replies;
   * nothing reads it since WhatsApp was removed. Optional for backwards
   * compatibility — older trigger rows enqueued before the column
   * landed default to auto behaviour.
   */
  deliveryMode?: "auto" | "silent";
  /**
   * Per-firing copy of the cron's `model_alias`. The trigger runner
   * prefers this over the target conversation's stored alias, so a cron
   * always runs on its configured model rather than inheriting whatever
   * model the conversation was last set to (e.g. a shared thread the
   * operator switched to a cheaper model). Optional for
   * backwards compatibility — older trigger rows enqueued before this
   * field fall back to the conversation's alias.
   */
  modelAlias?: string;
}

export interface TaskReportTrigger {
  kind: "task_report";
  taskId: string;
  taskName: string;
  summary: string;
}

export interface EventTrigger {
  kind: "event";
  eventKind: string;
  source?: string;
  metadata?: Record<string, unknown>;
}

/**
 * A program iteration firing (M46.1). Unlike a cron, a program runs
 * synchronously (not via the trigger_queue) — this trigger is constructed
 * in-memory purely to create the in-flight turn + render the user message,
 * mirroring `CronTrigger`. `deliveryMode` is carried for the planned push
 * channel; nothing reads it today.
 */
export interface ProgramTrigger {
  kind: "program";
  programName: string;
  programId: string;
  firedAt: string;
  /** The program's executable prompt, rendered as the user message. */
  prompt: string;
  deliveryMode?: "auto" | "silent";
  modelAlias?: string;
}

export type Trigger =
  HumanTrigger | CronTrigger | TaskReportTrigger | EventTrigger | ProgramTrigger;

// ── Rendering ─────────────────────────────────────────────────────

export function renderTriggerAsUserMessage(trigger: Trigger): CanonicalMessage {
  switch (trigger.kind) {
    case "human": {
      const hasBlocks = trigger.contentBlocks !== undefined && trigger.contentBlocks.length > 0;
      const hasFileNote = trigger.fileNote !== undefined && trigger.fileNote.length > 0;
      const hasFormNote = trigger.formNote !== undefined && trigger.formNote.length > 0;
      if (!hasBlocks && !hasFileNote && !hasFormNote)
        return { role: "user", content: trigger.text };

      const content: ContentBlock[] = [{ type: "text", text: trigger.text }];
      if (hasBlocks) content.push(...(trigger.contentBlocks ?? []));
      if (hasFormNote) content.push({ type: "text", text: trigger.formNote ?? "" });
      if (hasFileNote) content.push({ type: "text", text: trigger.fileNote ?? "" });
      return { role: "user", content };
    }

    case "cron":
      // Conversational crons carry a prompt — use it as the message content.
      // System crons have no prompt; the runbook provides instructions via system[].
      if (trigger.prompt) {
        return {
          role: "user",
          content: `[Cron: ${trigger.cronName}]\n\n${trigger.prompt}`,
        };
      }
      return {
        role: "user",
        content: `[Cron: ${trigger.cronName}, fired at ${trigger.firedAt}]`,
      };

    case "task_report":
      return {
        role: "user",
        content: `[Task report: ${trigger.taskName}]\n\n${trigger.summary}`,
      };

    case "event": {
      const source = trigger.source ? ` from ${trigger.source}` : "";
      const meta = trigger.metadata
        ? `\n\nMetadata:\n${JSON.stringify(trigger.metadata, null, 2)}`
        : "";
      return {
        role: "user",
        content: `[Event: ${trigger.eventKind}${source}]${meta}`,
      };
    }

    case "program":
      return {
        role: "user",
        content: `[Program: ${trigger.programName}]\n\n${trigger.prompt}`,
      };
  }
}
