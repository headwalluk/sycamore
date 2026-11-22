/**
 * The real program iteration runner (M46.1) — fills the executor's injected
 * `runIteration` seam.
 *
 * Runs a program's prompt as a single turn in a FRESH ephemeral conversation
 * (the own-conversation model — a program never inherits a chat thread's model
 * or context), modelled on how a conversational cron fires (Flow A:
 * `buildChatRequest` → `dispatchWithToolLoop` → `completeTurn`), but synchronous
 * so the executor records the run and reschedules from finish time.
 *
 * Deliberately leaner than the trigger-runner: no peer bio / roster /
 * inter-agent blocks, no post-turn maintenance, no retry
 * (the executor owns reschedule/retry). The program runs on ITS OWN model and
 * its OWN tool set.
 *
 * The exception is a `monologue` program (M50): it runs in the agent's
 * persistent inner monologue instead of a fresh conversation, reads the notes
 * the agent left with `note_to_self`, and gets post-turn maintenance so the
 * monologue is consolidated and dreamt like a chat. It is never offered
 * `note_to_self` itself.
 */

import type { Knex } from "knex";
import { config } from "../config/index.js";
import { log } from "../lib/log.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import { lookupTargetModalities } from "../providers/catalogue.js";
import type { CanonicalToolDef, ContentBlock } from "../providers/types.js";
import { buildChatRequest } from "../chat/request-builder.js";
import { dispatchWithToolLoop } from "../chat/dispatch.js";
import { renderTriggerAsUserMessage, type ProgramTrigger } from "../chat/triggers.js";
import {
  CONVERSATION_ORIGIN,
  completeTurn,
  createConversation,
  createInflightTurn,
  failTurn,
} from "../chat/turn-manager.js";
import { resolveLocale } from "../locale/index.js";
import type { MemoryStrategy } from "../memory/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { DirectoryHintInputs } from "../lib/directory-hints.js";
import { runPostTurnMaintenance, type PostTurnMaintenanceContext } from "../chat/post-turn.js";
import { getConversationWatermark } from "../memory/consolidation-executor.js";
import { resolveOpenMonologue } from "../monologue/conversation.js";
import { claimPendingNotes, releaseClaimedNotes, type SelfNote } from "../monologue/notes.js";
import { buildMonologuePrompt } from "../monologue/prompt.js";
import { NOTE_TO_SELF_TOOL } from "../tools/note-to-self/tool.js";
import type { IterationOutcome } from "./executor.js";
import { programDirectiveTool } from "./control-tools.js";
import {
  PROGRAM_ITERATION_MAX_TOOL_ROUNDS,
  PROGRAM_MAX_TOOL_ROUNDS_CEILING,
  type Program,
  type ProgramDirective,
} from "./types.js";

export interface ProgramRunnerDeps {
  db: Knex;
  memoryStrategy: MemoryStrategy;
  aliases: AliasMap;
  /** Live global enabled-tool set, read per run. */
  getEnabledTools: () => CanonicalToolDef[];
  toolRegistry: ToolRegistry;
  defaultMaxTokens: number;
  strategyName: string;
  helpersRoot?: string;
  directoryHints?: DirectoryHintInputs;
  defaultLocale?: string;
  /**
   * The inner monologue (M50). `enabled` mirrors `[monologue] enabled`;
   * `postTurn` is the same maintenance pipeline chat surfaces run, applied to
   * the monologue after each run. Absent (tests, or a node that never wired
   * it) means monologue programs fail loudly rather than run half-configured.
   */
  monologue?: {
    enabled: boolean;
    postTurn: PostTurnMaintenanceContext;
  };
}

/** Why a monologue program run was refused before it started. */
const MONOLOGUE_DISABLED_ERROR =
  "This is a monologue program, but the inner monologue is off. Set [monologue] enabled = true " +
  "in sycamore.toml, or switch the program to conversation_mode 'ephemeral'.";

/**
 * Scheduling meta-tools a program iteration is never offered *implicitly*.
 *
 * A scheduled prompt that can create or re-arm scheduled prompts is a
 * self-replication footgun: on Coop's first live program fire, a migrated cron
 * with the "global default set" tool scope called the old `cron_create` tool
 * and span up a duplicate `* * * * *` job. These names are stripped from the default (`allowedTools == null`) set. An operator who
 * genuinely wants a program to manage other programs opts in by listing the
 * tool explicitly in the program's `allowed_tools` — that path is honored as-is.
 *
 * Read-only inventory tools (`program_list`/`program_show`) are deliberately
 * absent here: they can't self-replicate.
 */
export const PROGRAM_SELF_REPLICATION_TOOLS: ReadonlySet<string> = new Set([
  "program_create",
  "program_update",
  "program_pause",
  "program_resume",
  "program_cancel",
]);

/**
 * Restrict the tool schemas the model sees to the program's allowed set.
 * `allowedTools == null` means "use the global default set" — but with the
 * self-replication meta-tools excluded (see PROGRAM_SELF_REPLICATION_TOOLS).
 */
export function resolveProgramTools(
  deps: Pick<ProgramRunnerDeps, "getEnabledTools">,
  program: Pick<Program, "allowedTools">,
): CanonicalToolDef[] {
  const enabled = deps.getEnabledTools();
  if (program.allowedTools == null) {
    return enabled.filter((tool) => !PROGRAM_SELF_REPLICATION_TOOLS.has(tool.name));
  }
  const allowed = new Set(program.allowedTools);
  return enabled.filter((tool) => allowed.has(tool.name));
}

/**
 * The effective tool-loop round cap for one iteration of `program`:
 * the program's own `maxToolRounds` when set, else the program default. Clamped
 * to `[1, PROGRAM_MAX_TOOL_ROUNDS_CEILING]` defensively — the write edge already
 * validates + clamps, but a legacy or hand-edited row can't hand the dispatcher
 * a zero/negative or runaway budget.
 */
export function resolveProgramToolRounds(program: Pick<Program, "maxToolRounds">): number {
  const requested = program.maxToolRounds ?? PROGRAM_ITERATION_MAX_TOOL_ROUNDS;
  return Math.max(1, Math.min(requested, PROGRAM_MAX_TOOL_ROUNDS_CEILING));
}

/**
 * Build the `runIteration` function the executor calls. Captures the shared
 * services; each call runs one iteration of `program` and returns its outcome.
 * Never throws — failures resolve to a `failed` outcome (the executor records
 * it and still reschedules).
 */
export function buildProgramIterationRunner(
  deps: ProgramRunnerDeps,
): (program: Program) => Promise<IterationOutcome> {
  return async function runIteration(program: Program): Promise<IterationOutcome> {
    // The program runs on its OWN model — never inherit a conversation's.
    let resolved;
    try {
      resolved = resolveAlias(program.modelAlias, deps.aliases);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error("program: alias resolution failed", {
        programId: program.id,
        alias: program.modelAlias,
        error: msg,
      });
      return { status: "failed", error: msg };
    }
    const provider = getProvider(resolved.target.provider);
    if (!provider) {
      const msg = `Provider "${resolved.target.provider}" is not configured`;
      log.error("program: provider not configured", {
        programId: program.id,
        provider: resolved.target.provider,
      });
      return { status: "failed", error: msg };
    }

    const isMonologue = program.conversationMode === "monologue";
    const monologue = deps.monologue;
    if (isMonologue && !monologue?.enabled) {
      log.error("program: monologue program refused, the inner monologue is off", {
        programId: program.id,
        name: program.name,
      });
      return { status: "failed", error: MONOLOGUE_DISABLED_ERROR };
    }

    const dispatchLocale = resolveLocale({
      conversationLocale: null,
      globalLocale: deps.defaultLocale,
    });

    const firedAt = new Date().toISOString();
    let conversationId: string;
    let claimedNotes: SelfNote[] = [];
    let consolidationWatermark = 0;
    let prompt = program.prompt;
    // A failed monologue run hands its notes back, so the next run sees them.
    const releaseNotes = async (): Promise<void> => {
      if (claimedNotes.length === 0) return;
      await releaseClaimedNotes(
        deps.db,
        claimedNotes.map((note) => note.id),
      );
      log.warn("program: monologue run failed, notes returned to the queue", {
        programId: program.id,
        notes: claimedNotes.length,
      });
    };

    if (isMonologue) {
      // The agent's persistent inner monologue: claim the unread notes and
      // put them after the prompt. History loads past the consolidation
      // watermark, as a chat's does, so the monologue stays bounded.
      conversationId = await resolveOpenMonologue(deps.db, {
        principalId: program.ownerPrincipalId,
        modelAlias: program.modelAlias,
      });
      claimedNotes = await claimPendingNotes(deps.db, conversationId);
      try {
        consolidationWatermark = await getConversationWatermark(
          deps.db,
          deps.strategyName,
          conversationId,
        );
        prompt = await buildMonologuePrompt(deps.db, program.prompt, claimedNotes, dispatchLocale);
      } catch (err) {
        await releaseNotes();
        throw err;
      }
      log.info("program: running in the inner monologue", {
        programId: program.id,
        conversationId,
        notes: claimedNotes.length,
      });
    } else {
      // Fresh ephemeral conversation per run (own-conversation; reaped by the
      // conversation-pruning housekeeping via metadata.ephemeral). Reuses the
      // `cron` origin so resume-exclusion + pruning apply for free — a dedicated
      // `program` origin is a small follow-up.
      conversationId = await createConversation(deps.db, {
        principalId: program.ownerPrincipalId,
        title: `${program.name} (program)`,
        modelAlias: program.modelAlias,
        origin: CONVERSATION_ORIGIN.cron,
        metadata: {
          source: "program",
          programId: program.id,
          programName: program.name,
          ephemeral: true,
        },
      });
    }

    const trigger: ProgramTrigger = {
      kind: "program",
      programName: program.name,
      programId: program.id,
      firedAt,
      prompt,
      deliveryMode: program.deliveryMode,
      modelAlias: program.modelAlias,
    };
    let turnId: string;
    let turnCreatedAt: string;
    try {
      ({ turnId, createdAt: turnCreatedAt } = await createInflightTurn(deps.db, {
        conversationId,
        trigger,
        modelAlias: program.modelAlias,
      }));
    } catch (err) {
      await releaseNotes();
      throw err;
    }

    // The self-management control plane. The program_directive tool records the
    // iteration's directive into this sink; we read it back after the loop and
    // hand it to the executor (which applies it deterministically). The tool's
    // schema is injected alongside the program's work tools, and a delegating
    // registry resolves its handler — so it rides this iteration only and is
    // never globally registered or reachable from chat.
    let capturedDirective: ProgramDirective | undefined;
    // The monologue never gets note_to_self: a monologue that could leave
    // notes for its own next run is a feedback loop.
    const allowedProgramTools = resolveProgramTools(deps, program);
    const programTools = isMonologue
      ? allowedProgramTools.filter((tool) => tool.name !== NOTE_TO_SELF_TOOL)
      : allowedProgramTools;
    const iterationTools = [...programTools, programDirectiveTool.toCanonicalSchema()];
    const iterationRegistry = {
      get: (name: string) =>
        name === programDirectiveTool.name ? programDirectiveTool : deps.toolRegistry.get(name),
    } as unknown as ToolRegistry;

    try {
      const request = await buildChatRequest(
        {
          conversationId,
          userMessage: renderTriggerAsUserMessage(trigger),
          userMessageSentAt: turnCreatedAt,
          target: resolved.target,
          modelAlias: program.modelAlias,
          tools: iterationTools,
          maxTokens: resolved.params.maxTokens ?? deps.defaultMaxTokens,
          temperature: resolved.params.temperature,
          topP: resolved.params.topP,
          helpersRoot: deps.helpersRoot,
          directoryHints: deps.directoryHints,
          locale: dispatchLocale,
          consolidationWatermark,
        },
        deps.db,
        deps.memoryStrategy,
      );

      const modelModalities = await lookupTargetModalities(request.target);
      const maxToolRounds = resolveProgramToolRounds(program);
      const {
        response,
        allContent,
        allToolResults,
        totalUsage,
        hitMaxToolRounds,
        cutOffToolCalls,
      } = await dispatchWithToolLoop(request, provider, {
        toolRegistry: iterationRegistry,
        flow: "conversation",
        maxToolRounds,
        toolContext: {
          env: config.env,
          flow: "conversation",
          db: deps.db,
          principalId: program.ownerPrincipalId,
          conversation: { id: conversationId, turnId },
          modelModalities,
          program: {
            id: program.id,
            recordDirective: (directive) => {
              capturedDirective = directive;
            },
          },
        },
      });

      // Store the whole-turn aggregates: allContent (every round's blocks) and
      // totalUsage (round-summed), not just the final round — otherwise the
      // turn row undercounts a multi-round iteration's true cost. (program_runs
      // already records totalUsage; this keeps the turn row consistent with it.)
      await completeTurn(
        deps.db,
        turnId,
        { ...response, content: allContent, usage: totalUsage },
        allToolResults,
      );

      // The monologue is consolidated and dreamt like a chat. Fire-and-forget,
      // as on every chat surface; the executor needn't wait for it.
      if (isMonologue && monologue) {
        void runPostTurnMaintenance(monologue.postTurn, conversationId).catch((err: unknown) => {
          log.error("program: monologue post-turn maintenance failed", {
            programId: program.id,
            conversationId,
            error: err,
          });
        });
      }

      log.info("program iteration ran", {
        programId: program.id,
        name: program.name,
        conversationId,
        turnId,
        model: response.model,
        hitToolRoundCap: hitMaxToolRounds ?? false,
      });

      if (hitMaxToolRounds) {
        log.warn(
          "program iteration hit the tool-round cap before finishing — its final state was " +
            "stripped. The executor will block the program so it stops re-running (and re-billing) " +
            "the same unfinished work. Raise the program's max_tool_rounds or narrow its scope, " +
            "then resume it.",
          {
            programId: program.id,
            name: program.name,
            model: response.model,
            toolRoundsCap: maxToolRounds,
          },
        );
      }

      // Every run that ran leaves an account of itself: its final reply,
      // shortened. For a cut-off run that's the model's own explanation.
      const summary = summariseReply(response.content);

      // A reply cut off at max_tokens didn't do what it set out to: a tool
      // call it was writing never ran. Recording that as "ok" let research
      // and blog programs fail silently for days (snag, 2026-11-06).
      const wasCutOff = cutOffToolCalls !== undefined;
      if (wasCutOff) {
        const error = describeCutOff(cutOffToolCalls, request.maxTokens);
        log.warn("program iteration was cut off at max_tokens; recording it as failed", {
          programId: program.id,
          name: program.name,
          error,
        });
        return {
          status: "failed",
          error,
          summary,
          conversationId,
          resultingTurnId: turnId,
          usage: totalUsage as unknown as Record<string, unknown>,
          directive: capturedDirective,
        };
      }

      return {
        status: "ok",
        summary,
        conversationId,
        resultingTurnId: turnId,
        usage: totalUsage as unknown as Record<string, unknown>,
        directive: capturedDirective,
        hitToolRoundCap: hitMaxToolRounds ?? false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await failTurn(deps.db, turnId, msg);
      await releaseNotes();
      log.warn("program iteration failed", {
        programId: program.id,
        name: program.name,
        error: msg,
      });
      // Honour a directive the model recorded before the failure (e.g. it asked
      // to escalate its model, then the turn errored) — the executor still
      // reschedules a failed run, so a pending escalation should carry forward.
      return {
        status: "failed",
        error: msg,
        conversationId,
        resultingTurnId: turnId,
        directive: capturedDirective,
      };
    }
  };
}

/** Longest run summary kept, in characters. A preview for the operator, not LLM input. */
const RUN_SUMMARY_MAX_CHARS = 500;

/** The reply's text, shortened to a run summary, or undefined when it has none. */
function summariseReply(content: ContentBlock[]): string | undefined {
  const text = content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .trim();
  if (text.length === 0) return undefined;
  const isTooLong = text.length > RUN_SUMMARY_MAX_CHARS;
  return isTooLong ? `${text.slice(0, RUN_SUMMARY_MAX_CHARS - 1)}…` : text;
}

/** The run error for a reply cut off at max_tokens. */
function describeCutOff(toolNames: string[], maxTokens: number): string {
  if (toolNames.length === 0) {
    return `Cut off at max_tokens (${maxTokens}) before the reply finished; anything it meant to do wasn't done.`;
  }
  const calls = toolNames.map((name) => `\`${name}\``).join(", ");
  return `Cut off at max_tokens (${maxTokens}) partway through ${calls}; that call wasn't run.`;
}
