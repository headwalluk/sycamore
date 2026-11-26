/**
 * Bounded tool output for `shell_exec` (M47.1).
 *
 * A single command can return far more than a conversation's context window can
 * afford — a 293 KB API dump (~73k tokens) wedged a production WhatsApp
 * conversation in July 2026.
 * So every non-empty stream is ALWAYS written to a file (an owner-private,
 * auto-reaped shell-output log the agent can re-query and the operator can
 * audit); the token threshold governs only the *inline* representation:
 *
 *   - Output at or under `maxInlineTokens` is returned verbatim inline, with the
 *     file path in `stdout_file`/`stderr_file` so it can be re-queried later.
 *   - Larger text output is snipped inline — first `headLines` + `__SNIPPED__` +
 *     last `tailLines` — plus a pointer so the agent can `grep`/`jq`/`awk` the
 *     file surgically instead of re-running the command.
 *   - Binary output is described via `file -b`; inline is a one-line note (no
 *     garbled bytes in context).
 *
 * Known secrets are redacted before anything is written. The buffer directory
 * is owner-private (0700): buffered command output can still contain sensitive
 * data, so `ensureShellOutputDir` gates the mode at startup
 * and repairs or fails loud. Files are age-reaped by the `shell_output`
 * housekeeping target (`pruneShellOutputBuffers`).
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../../lib/log.js";
import { toolResultRedactor } from "../../lib/secret-redactor.js";
import { pruneFilesOlderThan, type FilePruneResult } from "../../lib/prune-old-files.js";
import { estimateTokens } from "../../memory/token-estimator.js";
import { FILE_PERMISSIONS, GROUP_WORLD_BITS, PERMISSION_BITS_MASK } from "../../constants.js";

/** Mode for a buffered output file — owner read/write only. */
const BUFFER_FILE_MODE = 0o600;
/** `file -b` timeout — a quick classification, not a scan. */
const FILE_CMD_TIMEOUT_MS = 5000;
/** Character codes that mark text as binary. */
const NUL_CODE = 0x00;
const REPLACEMENT_CHAR_CODE = 0xfffd;
/** Replacement-char density (in the leading sample) above which text is treated as binary. */
const BINARY_REPLACEMENT_RATIO = 0.1;
/** Leading characters sampled for the binary-content heuristic. */
const BINARY_SAMPLE_CHARS = 4096;
/** Rough chars-per-token, for bounding the inline slice by characters as well as lines. */
const APPROX_CHARS_PER_TOKEN = 4;
/** Ellipsis marker appended/prepended when a slice is character-capped. */
const CAP_MARKER = "…";

export type StreamName = "stdout" | "stderr";

export interface OutputBufferConfig {
  /** Absolute path to the owner-private buffer directory. */
  dir: string;
  /** Streams at or under this estimated-token size are returned inline verbatim. */
  maxInlineTokens: number;
  /** Leading lines kept inline when a text stream is buffered. */
  headLines: number;
  /** Trailing lines kept inline when a text stream is buffered. */
  tailLines: number;
}

export interface BufferedStream {
  /** The text to place in the tool result (verbatim, a snip envelope, or a binary note). */
  text: string;
  /** Absolute path to the full buffered output, set only when buffered. */
  file?: string;
  /** Raw byte length of the stream. */
  bytes: number;
  /** True when `text` is a slice/note rather than the full output. */
  truncated: boolean;
}

/**
 * Ensure the buffer directory exists and is owner-private (0700). Buffered
 * command output can contain sensitive data, so a group/world-readable buffer
 * dir is a leak: we repair it if we can, and fail loud if we can't. Mirrors
 * `assertTomlPermissions` — call once at startup, before the tool is used.
 * Synchronous so the (sync) tool-registry bootstrap can gate before use.
 */
export function ensureShellOutputDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: FILE_PERMISSIONS.DATA_DIR_MODE });

  const mode = statSync(dir).mode & PERMISSION_BITS_MASK;
  if ((mode & GROUP_WORLD_BITS) === 0) return; // already owner-private

  try {
    chmodSync(dir, FILE_PERMISSIONS.DATA_DIR_MODE);
    log.warn("shell-output buffer dir had unsafe permissions; corrected to 0700", {
      dir,
      was: `0${mode.toString(8).padStart(3, "0")}`,
    });
  } catch (err) {
    throw new Error(
      `FATAL: shell-output buffer dir ${dir} is group/world-accessible ` +
        `(mode 0${mode.toString(8).padStart(3, "0")}) and could not be corrected to 0700: ` +
        `${err instanceof Error ? err.message : String(err)}. Buffered command output can ` +
        `contain sensitive data — refusing to continue.`,
      { cause: err },
    );
  }
}

/**
 * True when the text looks like binary rather than human-readable output. A NUL
 * byte is a strong signal; a high density of U+FFFD replacement chars means the
 * bytes didn't decode cleanly as UTF-8. Uses char codes (no binary literals in
 * source).
 */
function looksBinary(text: string): boolean {
  const sample = text.slice(0, BINARY_SAMPLE_CHARS);
  if (sample.length === 0) return false;
  let replacements = 0;
  let hasNul = false;
  for (let index = 0; index < sample.length; index++) {
    const code = sample.charCodeAt(index);
    if (code === NUL_CODE) {
      hasNul = true;
      break;
    }
    if (code === REPLACEMENT_CHAR_CODE) replacements++;
  }
  return hasNul || replacements / sample.length > BINARY_REPLACEMENT_RATIO;
}

/** Truncate a head slice to at most `cap` chars, marking the cut. */
function capHead(text: string, cap: number): string {
  return text.length <= cap ? text : text.slice(0, cap) + CAP_MARKER;
}

/** Truncate a tail slice to at most `cap` chars, marking the cut. */
function capTail(text: string, cap: number): string {
  return text.length <= cap ? text : CAP_MARKER + text.slice(text.length - cap);
}

/** Write a stream to a fresh owner-private file in the buffer dir; return its path. */
async function writeBuffer(text: string, stream: StreamName, dir: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(dir, `${stamp}-${randomUUID().slice(0, 8)}-${stream}.txt`);
  await writeFile(file, text, { mode: BUFFER_FILE_MODE });
  return file;
}

/** Classify a buffered file via `file -b`; returns undefined if `file` is unavailable. */
function describeFile(path: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("file", ["-b", path], { timeout: FILE_CMD_TIMEOUT_MS }, (err, stdout) => {
      if (err) {
        resolve(undefined);
        return;
      }
      resolve(stdout.trim() || undefined);
    });
  });
}

/**
 * Bound a single output stream. Every non-empty stream is ALWAYS written to a
 * file (an owner-private, auto-reaped shell-output log the agent can re-query
 * and the operator can audit); the token threshold governs only the *inline*
 * representation. Small text is returned verbatim with the file pointer riding
 * along; large text is sliced head/tail inline; binary is described. Returns the
 * (possibly rewritten) inline text plus buffering metadata.
 */
export async function bufferStream(
  rawText: string,
  stream: StreamName,
  config: OutputBufferConfig,
): Promise<BufferedStream> {
  // Known secrets are replaced before the file is written, so the buffer never
  // holds what the tool result wouldn't (see src/lib/secret-redactor.ts).
  const redaction = toolResultRedactor.redact(rawText);
  if (redaction.labels.length > 0) {
    log.warn("shell_exec: removed secrets from buffered output", {
      stream,
      secrets: redaction.labels,
    });
  }
  const text = redaction.text;
  const bytes = Buffer.byteLength(text, "utf8");
  // Empty streams aren't worth a file.
  if (text.length === 0) return { text, bytes: 0, truncated: false };

  // Always persist the full stream first; the inline shape is decided below.
  const file = await writeBuffer(text, stream, config.dir);

  if (looksBinary(text)) {
    const desc = await describeFile(file);
    const note = `[binary ${stream}: ${bytes} bytes, buffered to ${file}${desc ? ` — ${desc}` : ""}]`;
    return { text: note, file, bytes, truncated: true };
  }

  // Small enough to return verbatim — the file pointer still rides along.
  if (estimateTokens(text) <= config.maxInlineTokens) {
    return { text, file, bytes, truncated: false };
  }

  const lines = text.split("\n");
  // Cap each side by characters as well as lines, so a single enormous line
  // (minified JSON — the incident's shape) can't put the whole blob back inline
  // via the line slice. Generous enough that normal multi-line head/tail is never
  // clipped; it only bites a genuinely huge line.
  const perSideChars = config.maxInlineTokens * APPROX_CHARS_PER_TOKEN;
  const head = capHead(lines.slice(0, config.headLines).join("\n"), perSideChars);
  const tail = capTail(lines.slice(-config.tailLines).join("\n"), perSideChars);
  const envelope = [
    `[${stream}: ${lines.length} lines, ${bytes} bytes, ~${estimateTokens(text)} tokens — ` +
      `showing first ${config.headLines} + last ${config.tailLines} lines.`,
    `Full output buffered to: ${file}`,
    `Read it with the shell (grep/jq/sed/awk) — do NOT re-run the command to see the rest.]`,
    head,
    "__SNIPPED__",
    tail,
  ].join("\n");
  return { text: envelope, file, bytes, truncated: true };
}

export type ShellOutputPruneResult = FilePruneResult;

/**
 * Reap buffered output files older than the retention window. Deterministic,
 * no LLM — the `shell_output` housekeeping target. The buffer dir is pure
 * scratch, so this is aggressively short (hours, not days).
 */
export async function pruneShellOutputBuffers(
  dir: string,
  opts: { retentionHours: number; dryRun: boolean; now?: string },
): Promise<ShellOutputPruneResult> {
  return pruneFilesOlderThan(dir, { ...opts, label: "shell output" });
}
