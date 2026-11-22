/**
 * Hook consumer for activity signals (M39).
 *
 * Spawns an operator-configured executable fire-and-forget on every
 * signal: the event name is `argv[1]`, the full `ActivitySignal` is
 * written as JSON to the child's stdin. A timeout guards against a hung
 * script piling up processes or stalling the host. The command is run
 * directly (no shell), so there is no shell-injection surface — an
 * operator who needs arguments wraps them in their own script. All
 * failures are logged, never thrown: a telemetry hook must never break
 * turn processing.
 */

import { spawn } from "node:child_process";
import { log } from "../lib/log.js";
import { ACTIVITY_SIGNAL_EVENT, type ActivitySignal, type ActivityTracker } from "./tracker.js";

export interface HookEmitterConfig {
  /** Path to the executable to run on each signal. */
  command: string;
  /** Kill the child if it runs longer than this. */
  timeoutMs: number;
}

/** Subscribe a fire-and-forget hook-command consumer to the tracker. */
export function attachHookEmitter(tracker: ActivityTracker, config: HookEmitterConfig): void {
  tracker.on(ACTIVITY_SIGNAL_EVENT, (signal: ActivitySignal) => {
    runHook(config, signal);
  });
  log.info("activity: hook consumer attached", { command: config.command });
}

function runHook(config: HookEmitterConfig, signal: ActivitySignal): void {
  const child = spawn(config.command, [signal.event], {
    timeout: config.timeoutMs,
    stdio: ["pipe", "ignore", "pipe"],
  });

  // ENOENT (bad path) and similar arrive here asynchronously rather than
  // throwing from spawn() — log and move on.
  child.on("error", (err) => {
    log.warn("activity hook: failed to run", {
      command: config.command,
      event: signal.event,
      error: err,
    });
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  child.on("close", (code, signalName) => {
    if (signalName) {
      log.warn("activity hook: killed (likely timed out)", {
        command: config.command,
        event: signal.event,
        signal: signalName,
        timeoutMs: config.timeoutMs,
      });
    } else if (code && code !== 0) {
      log.warn("activity hook: non-zero exit", {
        command: config.command,
        event: signal.event,
        code,
        stderr: stderr.trim().slice(0, 500),
      });
    }
  });

  // Hand the payload to the child on stdin. Guard against EPIPE if the
  // child exits before reading.
  child.stdin?.on("error", (err) => {
    log.warn("activity hook: stdin write failed", {
      command: config.command,
      event: signal.event,
      error: err,
    });
  });
  child.stdin?.end(`${JSON.stringify(signal)}\n`);
}
