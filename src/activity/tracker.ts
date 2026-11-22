/**
 * Activity tracker (M39).
 *
 * Tracks how many turns are in flight across all flows and emits
 * outbound observability signals as Sycamore moves between idle and
 * working.
 *
 * This is the single internal source of activity signals. Delivery to
 * the outside world (a hook command, MQTT) is handled by separate
 * consumers that subscribe to the `"signal"` event — the tracker itself
 * knows nothing about how signals leave the process. If no consumer is
 * attached, the tracker still runs but nothing leaves the process.
 *
 * The model is an in-flight turn counter, from which the coarse
 * busy/idle edges are derived:
 *   - a turn starts → increment; on 0→1 emit `activity.busy`, then `turn.start`
 *   - a turn ends   → decrement; emit `turn.end`, then on 1→0 emit `activity.idle`
 *
 * Node is single-threaded, so a plain integer counter is race-free.
 */

import { EventEmitter } from "node:events";
import { log } from "../lib/log.js";

export type ActivityEvent = "activity.busy" | "activity.idle" | "turn.start" | "turn.end";

export type ActivityFlow = "conversation" | "task" | "handler" | "dream";

/** Per-turn descriptive params, captured at the dispatch site. */
export interface TurnParams {
  flow: ActivityFlow;
  /** Model alias (or resolved id) handling the turn. */
  model: string;
  /** Contact display name, or null for self / cron / system-initiated turns. */
  contact: string | null;
  /** Trigger kind that initiated the turn (human, cron, event, …). */
  trigger: string;
  conversationId?: string;
  taskId?: string;
  turnId?: string;
}

/** Per-turn params as carried on `turn.end` (adds outcome + duration). */
export interface TurnEndParams extends TurnParams {
  outcome?: string;
  durationMs?: number;
}

/** A single emitted signal. */
export interface ActivitySignal {
  event: ActivityEvent;
  /** ISO-8601 UTC timestamp. */
  ts: string;
  /** In-flight turn count immediately after this signal's transition. */
  inFlight: number;
  /** Present for `turn.start` / `turn.end`. */
  turn?: TurnEndParams;
}

/** Handle returned by {@link ActivityTracker.beginTurn}. Call `end()` once; extra calls are no-ops. */
export interface TurnHandle {
  end(outcome?: string): void;
}

/** The single event name the tracker emits; consumers subscribe to it. */
export const ACTIVITY_SIGNAL_EVENT = "signal";

export class ActivityTracker extends EventEmitter {
  private inFlight = 0;

  /** Current number of turns in flight. */
  get activeTurns(): number {
    return this.inFlight;
  }

  /**
   * Mark a turn as started. Returns a handle whose `end()` must be
   * called when the turn finishes — wrap the turn in try/finally so a
   * thrown turn can never leave the counter stuck "working".
   */
  beginTurn(params: TurnParams): TurnHandle {
    this.inFlight += 1;
    const startedAt = Date.now();

    if (this.inFlight === 1) {
      this.emitSignal("activity.busy");
    }
    this.emitSignal("turn.start", { ...params });

    let ended = false;
    return {
      end: (outcome?: string): void => {
        if (ended) return;
        ended = true;
        this.inFlight -= 1;
        this.emitSignal("turn.end", {
          ...params,
          ...(outcome !== undefined ? { outcome } : {}),
          durationMs: Date.now() - startedAt,
        });
        if (this.inFlight === 0) {
          this.emitSignal("activity.idle");
        }
      },
    };
  }

  private emitSignal(event: ActivityEvent, turn?: TurnEndParams): void {
    const signal: ActivitySignal = {
      event,
      ts: new Date().toISOString(),
      inFlight: this.inFlight,
      ...(turn ? { turn } : {}),
    };
    // A misbehaving consumer must never break turn processing. Consumers
    // are expected to be fire-and-forget and catch their own errors;
    // this is a final backstop so a synchronous throw in a listener
    // can't propagate into the dispatch path and abort a turn for the
    // sake of a telemetry consumer. We log rather than swallow silently.
    try {
      this.emit(ACTIVITY_SIGNAL_EVENT, signal);
    } catch (err) {
      log.warn("activity: signal consumer threw synchronously", { event, error: err });
    }
  }
}
