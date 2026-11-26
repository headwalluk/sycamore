/**
 * Minimal ANSI colour helpers for interactive CLI output (the onboard
 * wizard's status summaries, mostly).
 *
 * `src/cli/format.ts` is deliberately colour-free (tables/kv that pipe
 * cleanly). This module is the opposite corner: human-facing, TTY-only
 * colour for the wizard. It degrades to plain text when colour isn't
 * wanted, so piped or `NO_COLOR` output stays clean.
 *
 * Gating (any one disables colour):
 *   - `NO_COLOR` is set to a non-empty value (https://no-color.org).
 *   - stdout is not a TTY (piped, redirected, captured).
 *   - `TERM=dumb`.
 *
 * `NO_COLOR` / `TERM` are read from `process.env` because they are OS
 * conventions, not Sycamore config (same exemption as `LANG`, `HOME`,
 * `TERM` elsewhere). No Sycamore-specific setting lives here.
 */

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
} as const;

/**
 * Decide whether to emit colour. Inputs are injectable so this is
 * unit-testable without mutating the real environment / TTY.
 */
export function colourEnabled(
  // eslint-disable-next-line no-restricted-properties -- NO_COLOR and TERM are OS terminal conventions, not Sycamore settings
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = Boolean(process.stdout.isTTY),
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.TERM === "dumb") return false;
  return isTTY;
}

/** Wrap `text` in an ANSI code, but only when colour is enabled. */
function paint(code: string, text: string): string {
  return colourEnabled() ? `${code}${text}${ANSI.reset}` : text;
}

export const green = (text: string): string => paint(ANSI.green, text);
export const yellow = (text: string): string => paint(ANSI.yellow, text);
export const red = (text: string): string => paint(ANSI.red, text);
export const cyan = (text: string): string => paint(ANSI.cyan, text);
export const bold = (text: string): string => paint(ANSI.bold, text);
export const dim = (text: string): string => paint(ANSI.dim, text);
