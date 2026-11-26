/**
 * Would the daemon start with this config?
 *
 * Doctor can't import `src/config/index.ts` itself: it validates the TOML
 * at import time and throws, which would take doctor down with it. So a
 * short-lived child process imports it instead and reports back. The child
 * only reads: the config module checks permissions and parses, then the
 * child exits. Nothing listens, binds a socket or opens the database.
 */

import { spawnSync } from "node:child_process";

/** Long enough for a cold `tsx` start on a Raspberry Pi. */
const STARTUP_CHECK_TIMEOUT_MS = 60_000;
/** How much of the child's error output to keep. */
const MAX_ERROR_CHARS = 2000;
/** The daemon's environment; under `test` the config module skips the real TOML. */
const DAEMON_NODE_ENV = "production";
/** Printed by the child on success, so a silent crash can't pass for one. */
const STARTUP_OK_MARKER = "sycamore-doctor-config-ok";

export type StartupCheckOutcome = { ok: true } | { ok: false; error: string; timedOut: boolean };

/** The first meaningful line of an error dump: the thrown message, not the stack. */
export function startupErrorSummary(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const messageIndex = lines.findIndex((line) => /^(Error|[A-Z]\w*Error):/.test(line));
  if (messageIndex < 0) {
    return (lines[0] ?? "the check exited without saying why").slice(0, MAX_ERROR_CHARS);
  }
  // Some startup errors put their message on the lines after "Error:".
  const message = (lines[messageIndex] ?? "").replace(/^Error:\s*/, "");
  const chosen = message.length > 0 ? message : (lines[messageIndex + 1] ?? "");
  return chosen.slice(0, MAX_ERROR_CHARS);
}

export function checkDaemonWouldStart(
  configModuleUrl: URL = new URL("../config/index.js", import.meta.url),
): StartupCheckOutcome {
  const script = [
    `await import(${JSON.stringify(configModuleUrl.href)});`,
    `process.stdout.write(${JSON.stringify(STARTUP_OK_MARKER)});`,
  ].join("\n");
  // execArgv carries tsx's loader in a dev checkout, so the child can import
  // TypeScript the same way this process does.
  const child = spawnSync(
    process.execPath,
    [...process.execArgv, "--input-type=module", "--eval", script],
    {
      // eslint-disable-next-line no-restricted-properties -- the trial daemon inherits the operator's environment
      env: { ...process.env, NODE_ENV: DAEMON_NODE_ENV },
      encoding: "utf-8",
      timeout: STARTUP_CHECK_TIMEOUT_MS,
    },
  );

  const timedOut = child.error !== undefined && child.signal === "SIGTERM";
  const succeeded = child.status === 0 && (child.stdout ?? "").includes(STARTUP_OK_MARKER);
  if (succeeded) return { ok: true };
  if (timedOut) {
    return {
      ok: false,
      error: `no answer within ${STARTUP_CHECK_TIMEOUT_MS / 1000} seconds`,
      timedOut: true,
    };
  }
  const stderr = child.stderr ?? child.error?.message ?? "";
  return { ok: false, error: startupErrorSummary(stderr), timedOut: false };
}
