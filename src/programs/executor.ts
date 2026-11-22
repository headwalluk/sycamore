/**
 * Program executor (M46.1) — the orchestration brain.
 *
 * Runs one iteration of a due program and settles its next state: record the
 * run, apply the inter-iteration directive (model / cadence / pause / vars),
 * then reschedule or terminate per shape + outcome. The single-iteration-
 * concurrency lock (`running_since`) is held for the duration.
 *
 * The actual iteration execution is INJECTED (`ExecutorDeps.runIteration`), so
 * this whole brain is unit-testable with a mocked iteration and touches neither
 * the live scheduler nor the LLM path. The real `runIteration` — which builds a
 * request, runs it through `dispatchWithToolLoop` in the program's own
 * conversation, and produces a turn — is wired in a later chunk, along with
 * plugging `runDuePrograms` into the scheduler tick.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import {
  clearProgramRunning,
  markProgramRunning,
  parseProgramRow,
  patchProgramVars,
  queryDuePrograms,
  recordRun,
  setProgramModel,
  updateProgramNextRun,
  updateProgramStatus,
} from "./queries.js";
import { addSeconds, computeNextRunAt } from "./schedule.js";
import { evaluateSkip, type SkipDecision } from "./skip.js";
import type { Program, ProgramDirective, ProgramRunStatus } from "./types.js";

export type { ProgramDirective };

/** What one program iteration produced. `skipped` runs never execute, so not here. */
export interface IterationOutcome {
  status: Exclude<ProgramRunStatus, "skipped">; // "ok" | "failed"
  error?: string;
  conversationId?: string;
  resultingTurnId?: string;
  usage?: Record<string, unknown>;
  delivered?: boolean;
  summary?: string;
  directive?: ProgramDirective;
  /**
   * The tool loop force-terminated at the round cap before the agent finished.
   * The turn's final state was stripped, so re-running would repeat the same
   * expensive, unfinished work. The executor blocks the program on this.
   */
  hitToolRoundCap?: boolean;
}

/** Whether `runProgramOnce` dispatched the program or its skip rule said there was nothing to do. */
export type ProgramRunResult = "ran" | "skipped";

/** Per-call options for `runProgramOnce`. */
export interface RunProgramOptions {
  /** The daydream timer started this run (M50.1): tags the recorded run. */
  daydream?: boolean;
}

/** Why a program was auto-blocked — passed to the owner notification. */
export type BlockReason = "tool_round_cap";

export interface ExecutorDeps {
  /** Run one iteration. Real impl wires `dispatchWithToolLoop`; mocked in tests. */
  runIteration: (program: Program) => Promise<IterationOutcome>;
  /**
   * Notify the program's owner that it was auto-blocked (e.g. lands a notice in
   * their most-recent active conversation so a gateway bridge forwards it).
   * Optional — omitted in tests and when no notification surface is wired. Must
   * not throw; the executor guards it anyway.
   */
  notifyOwnerBlocked?: (program: Program, reason: BlockReason) => Promise<void>;
  /** Clock, injectable for deterministic tests. Defaults to real ISO now. */
  now?: () => string;
  /**
   * Whether `[monologue]` is on. When it's off, a monologue program's notes
   * skip rule is bypassed so the run reaches the iteration runner and fails
   * loudly ("the inner monologue is off") instead of skipping quietly for
   * ever, since with the monologue off no notes can ever arrive. Omitted in
   * tests: the skip rule then applies as written.
   */
  isMonologueEnabled?: () => boolean;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Check the program's skip rule (M50.1). A failed check doesn't skip: losing
 * a real run is worse than one wasted run, and the failure is logged.
 */
async function checkSkip(db: Knex, program: Program, deps: ExecutorDeps): Promise<SkipDecision> {
  const isMonologueOff = deps.isMonologueEnabled !== undefined && !deps.isMonologueEnabled();
  if (program.conversationMode === "monologue" && isMonologueOff) return { skip: false };

  try {
    return await evaluateSkip(db, program);
  } catch (err) {
    log.warn("program: skip check failed, running anyway", {
      programId: program.id,
      name: program.name,
      error: err,
    });
    return { skip: false };
  }
}

/**
 * Run one iteration of `program` and settle its next state. Holds the
 * single-flight lock for the duration. Never throws — an iteration failure is
 * caught, recorded as a failed run, and the program is still rescheduled.
 *
 * First, the program's skip rule (M50.1): when it says there's nothing to do,
 * a `skipped` run is recorded and the program is rescheduled as if it had run,
 * with no model call. A skipped `once` program completes, since its one
 * moment has passed.
 */
export async function runProgramOnce(
  db: Knex,
  program: Program,
  deps: ExecutorDeps,
  options: RunProgramOptions = {},
): Promise<ProgramRunResult> {
  const clock = deps.now ?? nowIso;
  const isDaydream = options.daydream ?? false;

  const skip = await checkSkip(db, program, deps);
  if (skip.skip) {
    const skippedAt = clock();
    await recordRun(db, {
      programId: program.id,
      status: "skipped",
      startedAt: skippedAt,
      endedAt: skippedAt,
      modelAlias: program.modelAlias,
      summary: skip.reason,
      daydream: isDaydream,
    });
    await settleNextState(db, program, {}, skippedAt);
    log.info("program: run skipped", {
      programId: program.id,
      name: program.name,
      reason: skip.reason,
      daydream: isDaydream,
    });
    return "skipped";
  }

  const startedAt = clock();
  await markProgramRunning(db, program.id, startedAt);

  let outcome: IterationOutcome;
  try {
    outcome = await deps.runIteration(program);
  } catch (err) {
    outcome = { status: "failed", error: err instanceof Error ? err.message : String(err) };
  }

  const endedAt = clock();

  try {
    return await settleRun(db, program, outcome, { startedAt, endedAt, isDaydream }, deps);
  } catch (err) {
    // The run happened but its bookkeeping failed (usually the database).
    // The program deliberately stays locked (`running_since` set) rather
    // than being released: next_run_at may not have advanced, and a
    // released program would run, and bill, again on the next tick.
    // Startup recovery clears the lock.
    log.error("program: run finished but recording it failed; program stays locked until restart", {
      programId: program.id,
      name: program.name,
      error: err,
    });
    throw err;
  }
}

/** Record a finished run and move the program to its next state, then unlock it. */
async function settleRun(
  db: Knex,
  program: Program,
  outcome: IterationOutcome,
  timing: { startedAt: string; endedAt: string; isDaydream: boolean },
  deps: ExecutorDeps,
): Promise<"ran"> {
  const { startedAt, endedAt, isDaydream } = timing;
  await recordRun(db, {
    programId: program.id,
    status: outcome.status,
    startedAt,
    endedAt,
    modelAlias: program.modelAlias,
    usage: outcome.usage ?? null,
    error: outcome.error ?? null,
    conversationId: outcome.conversationId ?? null,
    resultingTurnId: outcome.resultingTurnId ?? null,
    delivered: outcome.delivered ?? null,
    summary: outcome.summary ?? null,
    daydream: isDaydream,
  });

  const directive = outcome.directive ?? {};
  if (directive.nextModel) {
    await setProgramModel(db, program.id, directive.nextModel);
  }
  if (directive.vars) {
    const incoming = directive.vars;
    await patchProgramVars(db, program.id, (current) => ({ ...current, ...incoming }));
  }

  // A cap-hit takes precedence over normal rescheduling (and over a `once`
  // program's completion): the iteration didn't finish, so re-running just
  // re-bills the same work. Block the program and tell the owner. This runs
  // *after* directive application so a pre-cap escalation still carries forward.
  if (outcome.hitToolRoundCap) {
    await blockProgram(db, program, "tool_round_cap", deps);
    await clearProgramRunning(db, program.id);
    return "ran";
  }

  await settleNextState(db, program, directive, endedAt);

  await clearProgramRunning(db, program.id);
  return "ran";
}

/**
 * Park a program in the `blocked` state (recoverable via `program_resume`) and
 * best-effort notify its owner. `blocked` is non-terminal, so no `completed_at`
 * is stamped. A notification failure is logged, never fatal — the block itself
 * is the load-bearing action (it stops the token bleed).
 */
async function blockProgram(
  db: Knex,
  program: Program,
  reason: BlockReason,
  deps: ExecutorDeps,
): Promise<void> {
  await updateProgramNextRun(db, program.id, null);
  await updateProgramStatus(db, program.id, "blocked");
  log.warn("program auto-blocked", { programId: program.id, name: program.name, reason });

  if (!deps.notifyOwnerBlocked) return;
  try {
    await deps.notifyOwnerBlocked(program, reason);
  } catch (err) {
    log.error("program: owner block-notification failed", {
      programId: program.id,
      name: program.name,
      error: err,
    });
  }
}

/**
 * Decide the program's post-run lifecycle + schedule. Terminal cases first
 * (once fired / agent declared complete), then self-park (queue-drain emptied),
 * else reschedule. A directive `nextIntervalSeconds` is a one-off override of
 * the gap and does NOT mutate the program's configured schedule.
 */
async function settleNextState(
  db: Knex,
  program: Program,
  directive: ProgramDirective,
  finishedAt: string,
): Promise<void> {
  if (program.shape === "once" || directive.complete) {
    await updateProgramNextRun(db, program.id, null);
    await updateProgramStatus(db, program.id, "completed");
    return;
  }

  if (directive.pause) {
    await updateProgramNextRun(db, program.id, null);
    await updateProgramStatus(db, program.id, "paused");
    return;
  }

  // A daydream program has no clock: a one-off gap override would give it a
  // `next_run_at`, and it would then run outside the daydream gates (idle,
  // gap, cap, window). Ignore the override, visibly.
  const isDaydream = program.schedule.kind === "daydream";
  if (isDaydream && directive.nextIntervalSeconds != null) {
    log.warn("program: ignoring next-interval override on a daydream program", {
      programId: program.id,
      name: program.name,
      nextIntervalSeconds: directive.nextIntervalSeconds,
    });
  }
  const hasIntervalOverride = directive.nextIntervalSeconds != null && !isDaydream;

  const next = hasIntervalOverride
    ? addSeconds(finishedAt, directive.nextIntervalSeconds as number)
    : computeNextRunAt(program.schedule, finishedAt);
  await updateProgramNextRun(db, program.id, next);
}

/**
 * Run one iteration of every currently-due program. Returns the ids run.
 * (A later chunk calls this from the scheduler tick; the per-scope serialisation
 * + atomic claim live there.)
 */
export async function runDuePrograms(db: Knex, deps: ExecutorDeps, limit = 16): Promise<string[]> {
  const now = (deps.now ?? nowIso)();
  const due = await queryDuePrograms(db, now, limit);
  const ran: string[] = [];
  for (const row of due) {
    await runProgramOnce(db, parseProgramRow(row), deps);
    ran.push(row.id);
  }
  return ran;
}
