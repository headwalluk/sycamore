/**
 * Helpers for a `catch` that handles one expected failure and rethrows the rest.
 *
 * No imports, on purpose: the slim CLI entry points (`init`, `doctor`) use code that calls these
 * before `sycamore.toml` exists, so this module mustn't pull in config or the logger.
 */

/** The `code` of a Node system error (`ENOENT`, `EACCES`, …), or undefined for anything else. */
export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const { code } = error as { code: unknown };
  return typeof code === "string" ? code : undefined;
}

/** True when `error` is a Node system error with one of `codes`. */
export function hasErrnoCode(error: unknown, ...codes: string[]): boolean {
  const code = errnoCode(error);
  return code !== undefined && codes.includes(code);
}

/** Rethrows `error` unless it's a Node system error with one of `codes`. */
export function rethrowUnlessErrno(error: unknown, ...codes: string[]): void {
  if (!hasErrnoCode(error, ...codes)) {
    throw error;
  }
}

/** Rethrows `error` unless it's the `SyntaxError` that `JSON.parse` throws on malformed text. */
export function rethrowUnlessSyntaxError(error: unknown): void {
  if (!(error instanceof SyntaxError)) {
    throw error;
  }
}

/** Rethrows `error` unless it's a `RangeError` (an unknown locale, charset or time zone). */
export function rethrowUnlessRangeError(error: unknown): void {
  if (!(error instanceof RangeError)) {
    throw error;
  }
}

/** Rethrows `error` unless it's the `TypeError` that `new URL()` throws on a malformed URL. */
export function rethrowUnlessInvalidUrl(error: unknown): void {
  if (!(error instanceof TypeError)) {
    throw error;
  }
}
