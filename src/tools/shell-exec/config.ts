/**
 * Config parsing for the `shell_exec` tool's bounded-output feature (M47).
 *
 * `parseShellExecOutputConfig` turns the raw `[tools.shell_exec]` TOML section
 * into the runtime thresholds (`OutputBufferConfig` minus the dir, which the
 * bootstrap supplies from the resolved data dir). Missing values fall back to
 * `SHELL_OUTPUT_DEFAULTS`; wrong-typed values throw at startup, per CLAUDE.md.
 */

import { SHELL_OUTPUT_DEFAULTS } from "../../constants.js";

/** Raw `[tools.shell_exec]` section as it appears in `sycamore.toml`. */
export interface TomlShellExecConfig {
  /** Streams above this estimated-token size are buffered instead of returned inline. */
  output_max_inline_tokens?: number;
  /** Leading lines kept inline when a stream is buffered. */
  output_head_lines?: number;
  /** Trailing lines kept inline when a stream is buffered. */
  output_tail_lines?: number;
}

/** The resolved output thresholds (the buffer dir is injected by the bootstrap). */
export interface ParsedShellExecOutputConfig {
  maxInlineTokens: number;
  headLines: number;
  tailLines: number;
}

function positiveInt(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`[tools.shell_exec] ${key} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

export function parseShellExecOutputConfig(raw: unknown): ParsedShellExecOutputConfig {
  if (raw !== undefined && (typeof raw !== "object" || raw === null)) {
    throw new Error(`[tools.shell_exec] must be a table, got ${typeof raw}`);
  }
  const section = (raw ?? {}) as Record<string, unknown>;

  const maxInlineTokens =
    section.output_max_inline_tokens !== undefined
      ? positiveInt(section.output_max_inline_tokens, "output_max_inline_tokens")
      : SHELL_OUTPUT_DEFAULTS.MAX_INLINE_TOKENS;
  const headLines =
    section.output_head_lines !== undefined
      ? positiveInt(section.output_head_lines, "output_head_lines")
      : SHELL_OUTPUT_DEFAULTS.HEAD_LINES;
  const tailLines =
    section.output_tail_lines !== undefined
      ? positiveInt(section.output_tail_lines, "output_tail_lines")
      : SHELL_OUTPUT_DEFAULTS.TAIL_LINES;

  return { maxInlineTokens, headLines, tailLines };
}
