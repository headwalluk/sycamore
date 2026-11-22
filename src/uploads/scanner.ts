/**
 * Virus scanning for uploaded files (M55), by calling ClamAV.
 *
 * `clamdscan` talks to a running `clamd`. `clamd` runs as its own user and
 * can't read the agent's 0700 data directory, so it's called with
 * `--fdpass`, which hands `clamd` the open file instead of a path.
 * `clamscan` is standalone and loads its database on every scan.
 *
 * Exit codes decide the outcome: 0 clean, 1 infected, anything else (or a
 * timeout) an error.
 */

import { spawn } from "node:child_process";
import { UPLOAD_LIMITS, type UploadScanner } from "../constants.js";
import { log } from "../lib/log.js";

/** A scanner that actually runs: `"off"` never reaches this module. */
export type ActiveUploadScanner = Exclude<UploadScanner, "off">;

export interface ScannerSpec {
  kind: ActiveUploadScanner;
  /** The executable to run. Defaults to the scanner's own name, found on PATH. Tests point it at a fake. */
  command?: string;
}

export type ScanOutcome =
  | { result: "clean" }
  | { result: "infected"; detail: string }
  | { result: "error"; detail: string };

const EXIT_CLEAN = 0;
const EXIT_INFECTED = 1;
/** Scanner output kept for the log, in characters. */
const DETAIL_MAX_CHARS = 500;

const SCAN_ARGS: Record<ActiveUploadScanner, (path: string) => string[]> = {
  clamdscan: (path) => ["--fdpass", "--no-summary", path],
  clamscan: (path) => ["--no-summary", path],
};

/**
 * `clamdscan --ping` checks that `clamd` answers, not just that the client is
 * installed. `clamscan` has no daemon, so its version is enough.
 */
const CHECK_ARGS: Record<ActiveUploadScanner, string[]> = {
  clamdscan: ["--ping", "1"],
  clamscan: ["--version"],
};

interface RunResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  spawnError: Error | undefined;
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (err) {
    log.warn("uploads: couldn't kill a scanner that ran too long", { pid, error: err });
  }
}

function runScanner(command: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    // Its own process group, so a timeout kills anything the scanner started
    // too; otherwise a lingering child keeps the pipes open and `close` never
    // comes.
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    let timedOut = false;
    let spawnError: Error | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolvePromise({ exitCode, output: output.trim(), timedOut, spawnError });
    });
  });
}

function clip(text: string): string {
  return text.length > DETAIL_MAX_CHARS ? `${text.slice(0, DETAIL_MAX_CHARS)}…` : text;
}

/** Scan one file. Never throws: a scanner that can't run is an `error` outcome. */
export async function scanFile(
  path: string,
  scanner: ScannerSpec,
  timeoutMs: number = UPLOAD_LIMITS.SCAN_TIMEOUT_MS,
): Promise<ScanOutcome> {
  const command = scanner.command ?? scanner.kind;
  const run = await runScanner(command, SCAN_ARGS[scanner.kind](path), timeoutMs);

  if (run.spawnError !== undefined) {
    return { result: "error", detail: `could not run ${command}: ${run.spawnError.message}` };
  }
  if (run.timedOut) {
    return { result: "error", detail: `${command} took longer than ${timeoutMs} ms` };
  }
  if (run.exitCode === EXIT_CLEAN) return { result: "clean" };
  if (run.exitCode === EXIT_INFECTED) return { result: "infected", detail: clip(run.output) };
  return {
    result: "error",
    detail: clip(`${command} exited with ${String(run.exitCode)}: ${run.output}`),
  };
}

/**
 * Check at startup that the configured scanner is installed and, for
 * `clamdscan`, that `clamd` answers. Throws with a message that says what to
 * do, so a missing scanner stops the daemon instead of failing on the first
 * upload.
 */
export async function assertScannerReady(
  scanner: ScannerSpec,
  timeoutMs: number = UPLOAD_LIMITS.SCANNER_CHECK_TIMEOUT_MS,
): Promise<void> {
  const command = scanner.command ?? scanner.kind;
  const run = await runScanner(command, CHECK_ARGS[scanner.kind], timeoutMs);

  const isReady = run.spawnError === undefined && !run.timedOut && run.exitCode === EXIT_CLEAN;
  if (isReady) {
    log.info("uploads: virus scanner ready", { scanner: scanner.kind });
    return;
  }

  const reason =
    run.spawnError !== undefined
      ? run.spawnError.message
      : run.timedOut
        ? `no answer within ${timeoutMs} ms`
        : clip(`exited with ${String(run.exitCode)}: ${run.output}`);
  const hint =
    scanner.kind === "clamdscan"
      ? "Install ClamAV and make sure clamd is running (e.g. apt install clamav-daemon), "
      : "Install ClamAV (e.g. apt install clamav), ";
  throw new Error(
    `[uploads] is enabled with scan = "${scanner.kind}", but ${command} isn't ready (${reason}). ` +
      `${hint}set [uploads] scan = "off" explicitly, or set [uploads] enabled = false.`,
  );
}
