/**
 * shell_exec tool — run a shell command via `bash -c`.
 *
 * Full shell available: pipes, redirection, globs, command substitution.
 * Security boundary is the OS (filesystem perms, systemd sandbox, PATH),
 * not an in-app allowlist.
 *
 * Dev-mode only for v1 — the registry filters it out in production.
 *
 * M20.6 adds env-var injection of secrets: the LLM passes a
 * `secrets: { ENV_VAR: "secret_name" }` map, and Sycamore looks each
 * one up from the operator-configured backend and sets the
 * corresponding env var in the child process before it spawns. The
 * raw value never appears on argv, in command strings, or in audit
 * logs.
 */

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { log } from "../../lib/log.js";
import type { SecretsBackend } from "../../secrets/backend.js";
import type { Tool, ToolResult } from "../types.js";
import { parseStdoutEnvelope } from "./stdout-envelope.js";
import { bufferStream, type OutputBufferConfig } from "./output-buffer.js";

/**
 * Slug pattern for helper directory names. Same shape as secret names
 * (lowercase alphanumeric + underscore + dash, starts with
 * alphanumeric). Rejects path traversal (`../`, slashes), spaces,
 * uppercase, dots, and other shell-dangerous characters at the
 * resolution boundary so the helpersRoot directory remains a hard
 * floor on what `cwd` can be set to.
 */
const HELPER_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export interface ShellExecInput {
  command: string;
  timeout_seconds?: number;
  /**
   * Optional map of env-var-name → secret-name. Each named secret is
   * fetched from the backend at dispatch time and set as the matching
   * env var in the child process. Requires the operator to have
   * configured a secrets backend; absent that, requesting injection
   * is an error.
   */
  secrets?: Record<string, string>;
  /**
   * Optional helper slug. When set, the child process runs with `cwd`
   * set to the resolved helper directory (`<helpersRoot>/<helper>/`).
   * Lets helper README authors invoke bundled scripts as `bash
   * sync-docs.sh` instead of hardcoding absolute paths — portable
   * across operators with different `[directories].helpers`
   * configurations. Validated against `HELPER_SLUG_PATTERN`; rejects
   * traversal and unusual shapes at the resolution boundary.
   */
  helper?: string;
}

export interface ShellExecOutput {
  stdout: string;
  stderr: string;
  exit_code: number;
  /** Absolute path to the full stdout, present when it was buffered (large/binary). */
  stdout_file?: string;
  /** Absolute path to the full stderr, present when it was buffered (large/binary). */
  stderr_file?: string;
}

export interface ShellExecToolOptions {
  /**
   * Optional secrets backend used to look up values named via the
   * input `secrets` field. When undefined, any request to inject
   * secrets is rejected at the handler boundary with a clear error
   * — operator hasn't configured a backend.
   */
  secretsBackend?: SecretsBackend;
  /**
   * Absolute path to the operator's helpers root (resolved from
   * `[directories].helpers`). Used to resolve `helper` slugs in the
   * input to absolute cwd paths for the child process. When absent,
   * any request to set `helper` is rejected at the handler boundary.
   */
  helpersRoot?: string;
  /**
   * Bounded-output config (M47). When set, stdout/stderr above the token
   * threshold are buffered to files and only a head/tail slice is returned
   * inline. When absent, output is returned verbatim (legacy behaviour) — the
   * default export and tests run without buffering.
   */
  outputBuffer?: OutputBufferConfig;
}

const DEFAULT_TIMEOUT_SECONDS = 30;

/**
 * The model's `timeout_seconds`, when it's usable. NaN, zero or a negative
 * number would kill the command the moment it started, so those fall back to
 * the default, with a warning. There's no upper limit: long helper runs are
 * legitimate, and the OS is the boundary for what a command may do.
 */
function timeoutSecondsFor(requested: number | undefined): number {
  if (requested === undefined) return DEFAULT_TIMEOUT_SECONDS;
  const isUsable = typeof requested === "number" && Number.isFinite(requested) && requested > 0;
  if (!isUsable) {
    log.warn("shell_exec: ignoring an unusable timeout_seconds, using the default", {
      requested,
      default: DEFAULT_TIMEOUT_SECONDS,
    });
    return DEFAULT_TIMEOUT_SECONDS;
  }
  return requested;
}
const MS_PER_SECOND = 1000;
/** After a timeout, how long the command's processes get to exit on SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2000;
/** The exit code a timed-out command reports, as `timeout(1)` does. */
const TIMEOUT_EXIT_CODE = 124;
/** Per stream; past this the command is killed, as execFile's `maxBuffer` did. */
const MAX_BUFFER_BYTES = 1024 * 1024;
/** What a command reports when bash itself couldn't be started. */
const SPAWN_FAILED_EXIT_CODE = 127;

/**
 * Signal every process in a command's process group. The command runs
 * detached, so bash leads its own group and anything it starts (a helper's
 * Python, the Chromium that starts) is in it too. Killing only bash would
 * leave those running.
 */
function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch (err) {
    // ESRCH: the group has already gone, which is what we wanted.
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
    log.warn("shell_exec: couldn't signal the command's processes", { pid, signal, error: err });
  }
}

interface CommandOutcome {
  stdout: string;
  stderr: string;
  exitCode: number;
  hasTimedOut: boolean;
}

interface RunCommandOptions {
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/**
 * Run `bash -c <command>` in its own process group and collect its output.
 * On a timeout, or output over the buffer limit, the whole group is killed:
 * SIGTERM, then SIGKILL after a grace period. Resolves when bash has exited
 * and its output has closed; never rejects.
 */
function runCommand(command: string, options: RunCommandOptions): Promise<CommandOutcome> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], {
      detached: true,
      ...(options.env && { env: options.env }),
      ...(options.cwd && { cwd: options.cwd }),
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let hasTimedOut = false;
    let isOverBuffer = false;
    let isSettled = false;

    const killGroup = (): void => {
      signalProcessGroup(child.pid, "SIGTERM");
      // Not cancelled when bash exits: a process that ignores SIGTERM may
      // still be running after its output has closed.
      setTimeout(() => signalProcessGroup(child.pid, "SIGKILL"), KILL_GRACE_MS).unref();
    };

    const timeoutTimer = setTimeout(() => {
      hasTimedOut = true;
      killGroup();
    }, options.timeoutMs);

    const collect = (chunks: Buffer[], chunk: Buffer, total: number): number => {
      const newTotal = total + chunk.length;
      if (newTotal > MAX_BUFFER_BYTES) {
        if (!isOverBuffer) {
          isOverBuffer = true;
          log.warn("shell_exec output over the buffer limit, command killed", {
            command,
            max_bytes: MAX_BUFFER_BYTES,
          });
          killGroup();
        }
        return total;
      }
      chunks.push(chunk);
      return newTotal;
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = collect(stdoutChunks, chunk, stdoutBytes);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = collect(stderrChunks, chunk, stderrBytes);
    });

    const settle = (exitCode: number): void => {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timeoutTimer);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        hasTimedOut,
      });
    };

    child.on("error", (err) => {
      log.error("shell_exec couldn't start bash", { command, error: err });
      stderrChunks.push(Buffer.from(`Couldn't start bash: ${err.message}\n`));
      settle(SPAWN_FAILED_EXIT_CODE);
    });
    // "close" waits for the output to close as well as for bash to exit.
    child.on("close", (code) => {
      settle(code ?? 1);
    });
  });
}

/**
 * Factory — returns a shell_exec tool wired to (optionally) a
 * secrets backend for env-var injection. Call with `{ secretsBackend:
 * backend }` when secrets are configured; call with `{}` for an
 * injection-less tool.
 */
export function createShellExecTool(
  options: ShellExecToolOptions = {},
): Tool<ShellExecInput, ShellExecOutput> {
  const backend = options.secretsBackend;
  const outputBuffer = options.outputBuffer;
  const helpersRoot = options.helpersRoot;

  return {
    name: "shell_exec",
    description:
      "Run a shell command as the Sycamore system user via bash -c. " +
      "Full shell is available: pipes, redirection, globs, command substitution, " +
      "subshells, heredocs, && / || chains. stdout, stderr, and exit code are captured. " +
      "Optional `secrets` field injects named secrets as environment variables in the " +
      "child process — safer than putting credential values on the command line. " +
      "Helpers that need to return structured media (images, mixed text+image) can emit " +
      `a single JSON envelope on stdout: \`{"_sycamore_content": [ {"type":"text",...}, ` +
      `{"type":"image","media_type":"image/jpeg","data":"<base64>"} ]}\`. When the ` +
      "envelope parses cleanly, the blocks ride the tool_result through to vision-capable " +
      "models; malformed or absent envelopes fall back to plain stdout text. " +
      "OUTPUT FILES: stdout and stderr are always saved to files, whose paths are returned " +
      "in the `stdout_file`/`stderr_file` result fields — so you can re-read or re-parse an " +
      "earlier command's output later without re-running it. Small output is also shown " +
      "inline verbatim. LARGE output is snipped inline to the first and last lines separated " +
      "by a `__SNIPPED__` marker (with `Full output buffered to: <path>`); to see the omitted " +
      "middle, run another shell_exec that reads that file (grep/jq/sed/awk) — do NOT re-run " +
      "the original command, which just reproduces the same oversized output. Binary output " +
      "is shown as a one-line note with its `file` description.",

    input_schema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The shell command to execute.",
        },
        timeout_seconds: {
          type: "number",
          description: `Override the default timeout (${DEFAULT_TIMEOUT_SECONDS}s).`,
        },
        secrets: {
          type: "object",
          description:
            "Map of environment-variable-name to stored-secret-name. Each named " +
            "secret is fetched from the agent's secret store and set as the " +
            "corresponding env var in the child process. Example: " +
            '`{ "WP_PASSWORD": "vulnz_password" }` makes `$WP_PASSWORD` available ' +
            "inside the command, holding the value of the `vulnz_password` secret. " +
            "This is the way to use any stored credential in a command: the value " +
            "never enters the conversation. Never paste a secret's value into the " +
            "command text.",
          additionalProperties: { type: "string" },
        },
        helper: {
          type: "string",
          description:
            "Optional helper slug. When set, the command runs with its working " +
            "directory set to that helper's directory under the operator's " +
            "configured helpers root. Use this when invoking a script bundled " +
            "with a helper — the README can write `bash sync-docs.sh` instead " +
            "of hardcoding an absolute path. Lowercase alphanumeric / underscore " +
            "/ dash; must match an existing helper directory.",
        },
      },
      required: ["command"],
    },

    category: "system",
    capability_tags: ["shell_access", "reads_filesystem", "writes_filesystem", "network_egress"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler"],
    timeout_seconds: DEFAULT_TIMEOUT_SECONDS,
    cost_hint: "medium",
    // Operator opts in via `[tools] enabled = [..., "shell_exec"]` —
    // that explicit enable IS the consent gate. Earlier versions
    // carried `dev_only: true` as belt-and-braces while the safety
    // surface was being built (helpers, secrets injection, per-tool
    // safety.md). Now that those layers are in place, the registry's
    // explicit-enable + the safety.md prompt block are the real
    // boundary; `dev_only` was just producing silent disagreement
    // between operator TOML and runtime in production. CLAUDE.md
    // §"Security and trust rules": "shell_exec runs via bash -c
    // with no in-app allowlist. The full shell is available;
    // OS-level controls are the only real restriction."
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return {
        name: this.name,
        description: this.description,
        input_schema: this.input_schema,
      };
    },

    async handler(input: ShellExecInput): Promise<ToolResult<ShellExecOutput>> {
      const timeout = timeoutSecondsFor(input.timeout_seconds) * MS_PER_SECOND;

      // Resolve helper cwd, if requested. Failures here surface as a
      // clear tool error — don't run the command if the helper slug
      // doesn't validate or doesn't exist.
      let cwd: string | undefined;
      if (input.helper !== undefined) {
        if (!helpersRoot) {
          return {
            success: false,
            content: { stdout: "", stderr: "", exit_code: 0 },
            error: {
              code: "helpers_not_configured",
              message:
                "shell_exec.helper field set but no helpers root is wired in. " +
                "Operator must configure [directories].helpers in sycamore.toml.",
            },
          };
        }
        if (!HELPER_SLUG_PATTERN.test(input.helper)) {
          return {
            success: false,
            content: { stdout: "", stderr: "", exit_code: 0 },
            error: {
              code: "invalid_helper_slug",
              message:
                `Invalid helper slug "${input.helper}". ` +
                `Must match ${String(HELPER_SLUG_PATTERN)} ` +
                "— lowercase alphanumeric, underscore, dash; starts alphanumeric.",
            },
          };
        }
        const candidate = join(helpersRoot, input.helper);
        if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
          return {
            success: false,
            content: { stdout: "", stderr: "", exit_code: 0 },
            error: {
              code: "helper_not_found",
              message: `Helper "${input.helper}" not found at ${candidate}.`,
            },
          };
        }
        cwd = candidate;
      }

      // Resolve secrets before spawning. Failures here surface as a
      // clear tool error — don't run the command if we can't prepare
      // its env.
      let childEnv: NodeJS.ProcessEnv | undefined;
      if (input.secrets && Object.keys(input.secrets).length > 0) {
        if (!backend) {
          return {
            success: false,
            content: { stdout: "", stderr: "", exit_code: 0 },
            error: {
              code: "secrets_not_configured",
              message:
                "shell_exec.secrets injection requested but no secrets backend is " +
                "configured. Set [secrets] passphrase in sycamore.toml to enable.",
            },
          };
        }

        // eslint-disable-next-line no-restricted-properties -- the command inherits the daemon's environment, plus injected secrets
        childEnv = { ...process.env };
        const injected: string[] = [];
        for (const [envVar, secretName] of Object.entries(input.secrets)) {
          const entry = await backend.get(secretName);
          if (!entry) {
            return {
              success: false,
              content: { stdout: "", stderr: "", exit_code: 0 },
              error: {
                code: "secret_not_found",
                message: `Secret "${secretName}" (requested for env var ${envVar}) not found.`,
              },
            };
          }
          childEnv[envVar] = entry.value;
          injected.push(`${envVar} from secret ${secretName}`);
        }
        log.info("shell_exec injecting secrets", { injected });
      }

      log.debug("shell_exec", {
        command: input.command,
        timeout_ms: timeout,
        with_secrets: !!input.secrets,
        ...(cwd && { cwd }),
      });

      const outcome = await runCommand(input.command, {
        timeoutMs: timeout,
        ...(childEnv && { env: childEnv }),
        ...(cwd && { cwd }),
      });
      const { stdout, stderr } = outcome;
      const exit_code = outcome.exitCode;

      if (outcome.hasTimedOut) {
        log.warn("shell_exec timed out", { command: input.command, timeout_ms: timeout });
        return {
          success: false,
          content: { stdout, stderr, exit_code: TIMEOUT_EXIT_CODE },
          error: {
            code: "TIMEOUT",
            message: `Command timed out after ${timeout / MS_PER_SECOND}s.`,
          },
        };
      }

      if (exit_code !== 0) {
        log.debug("shell_exec non-zero exit", {
          command: input.command,
          exit_code,
        });
      }

      const errorBlock =
        exit_code !== 0
          ? {
              error: {
                code: "NON_ZERO_EXIT",
                message: `Command exited with code ${exit_code}.`,
              },
            }
          : {};

      // Deliberate media output (the `_sycamore_content` envelope) is
      // adopted as content blocks and left entirely untouched — buffering
      // is only for the plain stdout/stderr text path.
      const contentBlocks = parseStdoutEnvelope(stdout);
      if (contentBlocks) {
        log.debug("shell_exec adopted stdout envelope", {
          command: input.command,
          blocks: contentBlocks.length,
        });
        return {
          success: exit_code === 0,
          content: { stdout, stderr, exit_code },
          contentBlocks,
          ...errorBlock,
        };
      }

      // Bound oversized plain output: buffer to a file and return only a
      // head/tail slice inline. A buffering failure must never break the
      // command — fall back to the raw output and log.
      if (outputBuffer) {
        try {
          const out = await bufferStream(stdout, "stdout", outputBuffer);
          const err = await bufferStream(stderr, "stderr", outputBuffer);
          return {
            success: exit_code === 0,
            content: {
              stdout: out.text,
              stderr: err.text,
              exit_code,
              ...(out.file && { stdout_file: out.file }),
              ...(err.file && { stderr_file: err.file }),
            },
            ...errorBlock,
          };
        } catch (bufErr) {
          log.warn("shell_exec output buffering failed, returning raw output", {
            command: input.command,
            error: bufErr,
          });
        }
      }

      return {
        success: exit_code === 0,
        content: { stdout, stderr, exit_code },
        ...errorBlock,
      };
    },
  };
}

/**
 * Backward-compatible default export — a shell_exec tool with no
 * secrets backend wired in. New call sites should prefer
 * `createShellExecTool({ secretsBackend: … })`.
 */
export const shellExecTool: Tool<ShellExecInput, ShellExecOutput> = createShellExecTool();
