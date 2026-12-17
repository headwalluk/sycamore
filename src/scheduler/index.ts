/**
 * Scheduler — the engine that drives all async work in Sycamore.
 *
 * Runs in-process alongside the HTTP server. Uses an EventEmitter for
 * sub-millisecond wake signals and a safety-net setInterval that fires
 * once per minute regardless.
 *
 * The scheduler queries two consumer tables each tick: trigger_queue
 * (events) and programs (M46 — the unified successor to the
 * old tasks + cron_jobs branches). It enforces per-scope serialization (one
 * in-flight turn per conversation, one in-flight iteration per program) and a
 * global concurrency cap.
 *
 * On a tick where nothing else was dispatched, it also checks the daydream
 * timer (M50.1): when the agent is idle, one non-urgent `daydream` program
 * runs. See src/daydream/timer.ts.
 */

import { EventEmitter } from "node:events";
import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { queryPendingTriggers, hasInflightTurn } from "./queries.js";
import { runTrigger } from "./trigger-runner.js";
import { ConversationGate } from "../chat/conversation-gate.js";
import { runProgramOnce, type BlockReason, type ExecutorDeps } from "../programs/executor.js";
import { queryDuePrograms, parseProgramRow } from "../programs/queries.js";
import { buildProgramIterationRunner, type ProgramRunnerDeps } from "../programs/run-iteration.js";
import type { Program, ProgramRow } from "../programs/types.js";
import type { ActivityTracker } from "../activity/tracker.js";
import { isProcessLockHeld } from "../lib/process-lock.js";
import {
  checkDaydreamGates,
  runDaydream,
  type DaydreamContext,
  type DaydreamSettings,
} from "../daydream/timer.js";
import type { SchedulerConfig, TriggerRunnerDeps, TriggerQueueRow } from "./types.js";

export interface SchedulerDeps {
  db: Knex;
  triggerRunnerDeps: TriggerRunnerDeps;
  /**
   * One turn at a time per conversation, shared with the chat socket.
   * Omitted in tests and minimal constructions; the scheduler then makes
   * its own.
   */
  conversationGate?: ConversationGate;
  /**
   * Optional program-runner deps (M46.1). When present, the scheduler
   * scans due programs each tick and runs one iteration of each in its
   * own conversation. When omitted, programs are never run — preserves
   * the minimal-construction behaviour used by tests.
   */
  programRunnerDeps?: ProgramRunnerDeps;
  /**
   * Optional hook to notify a program's owner when it is auto-blocked (e.g.
   * hit its tool-round cap). Wired to the blocked-notifier in app startup;
   * omitted in tests and minimal constructions.
   */
  notifyProgramBlocked?: (program: Program, reason: BlockReason) => Promise<void>;
  /**
   * Optional daydream timer (M50.1). Needs `programRunnerDeps` too, since a
   * daydream is a program run. Omitted in tests and minimal constructions.
   */
  daydream?: SchedulerDaydreamDeps;
}

/** What the scheduler needs to run the daydream timer. */
export interface SchedulerDaydreamDeps {
  settings: DaydreamSettings;
  /** IANA timezone of the agent-local clock. */
  timezone: string;
  /** Counts chat-socket and trigger turns in flight; the scheduler adds its own work. */
  activityTracker?: ActivityTracker;
  /** The dream / housekeeping lockfile. */
  memoryLockPath: string;
  /** A held memory lock older than this is treated as stale. */
  memoryLockStaleMs: number;
}

export class Scheduler {
  private readonly emitter = new EventEmitter();
  private readonly db: Knex;
  private readonly triggerRunnerDeps: TriggerRunnerDeps;
  private readonly conversationGate: ConversationGate;
  /** The built program iteration runner, or null when programs aren't wired. */
  private readonly runProgramIteration: ReturnType<typeof buildProgramIterationRunner> | null;
  /** Owner block-notification hook, or null when not wired. */
  private readonly notifyProgramBlocked:
    ((program: Program, reason: BlockReason) => Promise<void>) | null;
  private readonly config: SchedulerConfig;
  /** The daydream timer's context, or null when it isn't wired or is off. */
  private readonly daydream: DaydreamContext | null;

  private isTicking = false;
  /** Whether `[monologue]` is on, from the program runner's deps. */
  private readonly isMonologueEnabled: boolean;
  /** A daydream is running (it's also counted in `inflightCount`). */
  private isDaydreaming = false;
  private inflightCount = 0;
  /** In-flight program ids — the in-memory half of the single-iteration lock. */
  private readonly inflightPrograms = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  private inflightPromises: Set<Promise<void>> = new Set();
  /** The tick now running, or the last one; `stop()` waits for it. Never rejects. */
  private currentTick: Promise<void> = Promise.resolve();

  constructor(deps: SchedulerDeps, config: SchedulerConfig) {
    this.db = deps.db;
    this.triggerRunnerDeps = deps.triggerRunnerDeps;
    this.conversationGate = deps.conversationGate ?? new ConversationGate();
    this.runProgramIteration = deps.programRunnerDeps
      ? buildProgramIterationRunner(deps.programRunnerDeps)
      : null;
    this.notifyProgramBlocked = deps.notifyProgramBlocked ?? null;
    this.isMonologueEnabled = deps.programRunnerDeps?.monologue?.enabled ?? false;
    this.config = config;
    this.daydream = this.buildDaydreamContext(deps);
  }

  /**
   * Build the daydream timer's context, or null when there's nothing to run
   * (not configured, switched off, or programs aren't wired).
   */
  private buildDaydreamContext(deps: SchedulerDeps): DaydreamContext | null {
    const daydream = deps.daydream;
    if (!daydream || !daydream.settings.enabled) return null;
    if (!this.runProgramIteration) {
      log.warn("daydream: enabled, but programs aren't wired into the scheduler; timer off");
      return null;
    }
    const tracker = daydream.activityTracker;
    const periods = daydream.settings.periods
      .map(
        (period) =>
          `${period.windowText} (idle ${period.idleMinutes}m, gap ${period.minGapMinutes}m)`,
      )
      .join(", ");
    log.info("daydream: timer on", {
      periods,
      maxPerDay: daydream.settings.maxPerDay,
      timezone: daydream.timezone,
    });
    return {
      db: this.db,
      settings: daydream.settings,
      timezone: daydream.timezone,
      isBusy: () => this.inflightCount > 0 || (tracker?.activeTurns ?? 0) > 0,
      isMemoryLockHeld: () =>
        isProcessLockHeld(daydream.memoryLockPath, daydream.memoryLockStaleMs),
      executorDeps: this.programExecutorDeps(),
    };
  }

  /**
   * Start the scheduler: set up the safety-net periodic tick
   * and the event-driven wake listener.
   */
  start(): void {
    this.timer = setInterval(() => {
      void this.runTick();
    }, this.config.fallbackTickSeconds * 1000);

    this.emitter.on("wake", () => {
      queueMicrotask(() => {
        void this.runTick();
      });
    });

    log.info("scheduler started", {
      fallbackTickSeconds: this.config.fallbackTickSeconds,
      maxConcurrentRuns: this.config.maxConcurrentRuns,
    });
  }

  /**
   * Signal the scheduler that new work may be available.
   * Called by producers after writing to the DB.
   */
  signal(): void {
    this.emitter.emit("wake");
  }

  /**
   * Gracefully stop the scheduler.
   * Stops accepting new work and waits for the tick in progress and
   * in-flight dispatches to complete, up to the configured grace period.
   */
  async stop(): Promise<void> {
    this.stopping = true;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    this.emitter.removeAllListeners("wake");

    if (this.isTicking || this.inflightPromises.size > 0) {
      log.info("scheduler stopping, waiting for in-flight work", {
        inflight: this.inflightPromises.size,
        isTicking: this.isTicking,
      });

      const grace = this.config.shutdownGraceSeconds * 1000;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        deadlineTimer = setTimeout(resolve, grace);
      });

      await Promise.race([this.drain(), deadline]);
      clearTimeout(deadlineTimer);

      if (this.isTicking || this.inflightPromises.size > 0) {
        log.warn("scheduler shutdown grace expired, abandoning in-flight work", {
          remaining: this.inflightPromises.size,
          isTicking: this.isTicking,
        });
      }
    }

    log.info("scheduler stopped");
  }

  /** Wait for the tick in progress, then for the work in flight once it's done. */
  private async drain(): Promise<void> {
    await this.currentTick;
    await Promise.all(this.inflightPromises);
  }

  /**
   * Run a single tick. Re-entrancy-safe: if a tick is already running,
   * this call is a no-op. The currently-running tick's DB query will
   * pick up any new rows regardless.
   */
  private async runTick(): Promise<void> {
    if (this.isTicking || this.stopping) return;
    this.isTicking = true;
    this.currentTick = this.tick();
    await this.currentTick;
  }

  /**
   * One tick's work. `stop()` can be called during any of its awaits, so
   * `stopping` is checked again before anything is claimed or started.
   */
  private async tick(): Promise<void> {
    try {
      const now = new Date().toISOString();
      const availableSlots = this.config.maxConcurrentRuns - this.inflightCount;

      if (availableSlots <= 0) {
        log.debug("scheduler tick: no available slots", { inflight: this.inflightCount });
        return;
      }

      // Query pending triggers.
      const triggers = await queryPendingTriggers(this.db, now, this.config.candidateBudgetPerTick);

      // Query due programs (M46). Only consulted when programs are wired.
      const duePrograms = this.runProgramIteration
        ? await queryDuePrograms(this.db, now, this.config.candidateBudgetPerTick)
        : [];

      // Filter by per-scope serialization: skip triggers whose target
      // conversation already has an in-flight turn.
      const eligible: TriggerQueueRow[] = [];
      const busyConversations = new Set<string>();

      for (const trigger of triggers) {
        if (trigger.target_kind !== "conversation") {
          // Handler-targeted triggers don't need conversation serialization.
          eligible.push(trigger);
          continue;
        }

        // Skip if we already know this conversation is busy (from this batch).
        if (busyConversations.has(trigger.target_id)) continue;

        // The gate covers a chat turn that hasn't created its turn row
        // yet; the DB check covers anything the gate can't see.
        const busy =
          this.conversationGate.isBusy(trigger.target_id) ||
          (await hasInflightTurn(this.db, trigger.target_id));
        if (busy) {
          busyConversations.add(trigger.target_id);
          continue;
        }

        eligible.push(trigger);
        // Mark this conversation as busy for the rest of this batch,
        // so we don't dispatch two triggers for the same conversation.
        busyConversations.add(trigger.target_id);
      }

      // Filter programs: single-iteration concurrency. queryDuePrograms
      // already excludes programs holding the DB lock (running_since set);
      // the in-memory set closes the window between this tick's query and
      // the async dispatch claiming that lock.
      const eligiblePrograms = duePrograms.filter(
        (program) => !this.inflightPrograms.has(program.id),
      );

      // Cap at available slots (triggers first, then programs).
      const toDispatch = eligible.slice(0, availableSlots);
      const programSlots = availableSlots - toDispatch.length;
      const programsToDispatch = eligiblePrograms.slice(0, Math.max(0, programSlots));

      if (toDispatch.length > 0 || programsToDispatch.length > 0) {
        log.debug("scheduler tick: dispatching", {
          triggers: toDispatch.length,
          programs: programsToDispatch.length,
          queried: triggers.length,
          eligible: eligible.length,
          duePrograms: duePrograms.length,
          inflight: this.inflightCount,
        });
      }

      // Dispatch each trigger candidate asynchronously.
      for (const trigger of toDispatch) {
        if (this.stopping) break;
        // Claim it before counting it: if the claim throws, the tick's
        // catch logs it and the slot was never taken, so capacity can't
        // leak. The status check makes the claim conditional, so a
        // trigger already claimed isn't dispatched twice.
        const claimed = await this.db("trigger_queue")
          .where({ id: trigger.id, status: "pending" })
          .update({ status: "processing", picked_up_at: now });
        if (claimed !== 1) {
          log.warn("scheduler: trigger was no longer pending when claimed; skipping", {
            triggerId: trigger.id,
          });
          continue;
        }
        if (this.stopping) {
          // Stopped while claiming: hand it back for the next start.
          await this.db("trigger_queue")
            .where({ id: trigger.id, status: "processing" })
            .update({ status: "pending", picked_up_at: null });
          break;
        }
        this.inflightCount++;

        const promise = this.dispatchTrigger(trigger);
        this.inflightPromises.add(promise);

        // Clean up when done — don't await here.
        void promise.then(() => {
          this.inflightPromises.delete(promise);
          this.inflightCount--;
          // Signal so the next tick can pick up more work.
          this.signal();
        });
      }

      // Dispatch each due program iteration (M46).
      for (const row of programsToDispatch) {
        if (this.stopping) break;
        this.inflightCount++;
        this.inflightPrograms.add(row.id);
        const promise = this.dispatchProgram(row);
        this.inflightPromises.add(promise);
        void promise.then(() => {
          this.inflightPromises.delete(promise);
          this.inflightPrograms.delete(row.id);
          this.inflightCount--;
          this.signal();
        });
      }

      // Daydream (M50.1): only on a tick that dispatched nothing else.
      const dispatchedNothing = toDispatch.length === 0 && programsToDispatch.length === 0;
      if (dispatchedNothing && !this.stopping) {
        await this.maybeStartDaydream(now);
      }
    } catch (err) {
      log.error("scheduler tick failed", err);
    } finally {
      this.isTicking = false;
    }
  }

  /**
   * The executor deps every program run uses, scheduled or daydream. Only
   * called when programs are wired.
   */
  private programExecutorDeps(): ExecutorDeps {
    const runIteration = this.runProgramIteration;
    if (!runIteration) {
      throw new Error("programExecutorDeps called without programRunnerDeps wired");
    }
    return {
      runIteration,
      notifyOwnerBlocked: this.notifyProgramBlocked ?? undefined,
      isMonologueEnabled: () => this.isMonologueEnabled,
    };
  }

  /**
   * Check the daydream gates and, if they're open, start one daydream as
   * tracked in-flight work. The run isn't awaited here, so a long daydream
   * never holds up the next tick.
   */
  private async maybeStartDaydream(now: string): Promise<void> {
    const daydream = this.daydream;
    if (!daydream || this.isDaydreaming) return;

    const gate = await checkDaydreamGates(daydream, now);
    if (this.stopping) return;
    if (!gate.open) {
      log.debug("daydream: held", { reason: gate.reason, period: gate.period ?? "none" });
      return;
    }

    this.isDaydreaming = true;
    this.inflightCount++;
    // Re-signal afterwards only if the daydream did something (a run, or a
    // skip, which starts the gap). With no candidates at all it recorded
    // nothing, and an immediate re-signal would spin; the fallback tick
    // looks again later.
    let didAnything = false;
    const promise = runDaydream(daydream)
      .then((outcome) => {
        didAnything = outcome.ranProgramId !== null || outcome.skippedProgramIds.length > 0;
      })
      .catch((err: unknown) => {
        log.error("daydream: run failed", { error: err });
      });
    this.inflightPromises.add(promise);
    void promise.then(() => {
      this.inflightPromises.delete(promise);
      this.inflightCount--;
      this.isDaydreaming = false;
      if (didAnything) this.signal();
    });
  }

  /**
   * Dispatch a single program iteration. runProgramOnce contains its own
   * errors (records a failed run, applies the directive, reschedules) and
   * never throws; this outer catch is belt-and-braces.
   */
  private async dispatchProgram(row: ProgramRow): Promise<void> {
    if (!this.runProgramIteration) {
      log.error("program dispatch invoked without programRunnerDeps wired — dropping", {
        programId: row.id,
      });
      return;
    }
    try {
      await runProgramOnce(this.db, parseProgramRow(row), this.programExecutorDeps());
    } catch (err) {
      log.error("unexpected error in program dispatch", { programId: row.id, error: err });
    }
  }

  /**
   * Dispatch a single trigger. Errors are caught and handled by
   * the trigger runner's retry logic — this method never throws.
   */
  private async dispatchTrigger(trigger: TriggerQueueRow): Promise<void> {
    try {
      const retryConfig = {
        retryLimit: this.config.triggerRetryLimit,
        retryBackoffSeconds: this.config.triggerRetryBackoffSeconds,
      };
      const run = (): Promise<void> => runTrigger(trigger, this.triggerRunnerDeps, retryConfig);
      // A conversation trigger takes its turn through the gate, so it
      // waits for a chat turn that started after this tick checked.
      const isConversationTrigger = trigger.target_kind === "conversation";
      if (isConversationTrigger) {
        await this.conversationGate.run(trigger.target_id, run);
      } else {
        await run();
      }
    } catch (err) {
      // runTrigger handles its own errors, but if something truly
      // unexpected escapes, log it and mark the trigger as failed.
      log.error("unexpected error in trigger dispatch", { triggerId: trigger.id, error: err });
      try {
        await this.db("trigger_queue")
          .where("id", trigger.id)
          .update({
            status: "failed",
            processed_at: new Date().toISOString(),
            last_error: err instanceof Error ? err.message : String(err),
          });
      } catch (dbErr) {
        log.error("failed to mark trigger as failed after unexpected error", {
          triggerId: trigger.id,
          error: dbErr,
        });
      }
    }
  }
}
