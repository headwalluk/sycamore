/**
 * The chars ÷ 4 token estimate for plain text.
 *
 * Kept apart from `token-estimator.ts` so it imports nothing: doctor needs
 * the same estimate the request builders use, and doctor can't reach the
 * logger (`tests/doctor-imports.test.ts`). `token-estimator.ts` re-exports
 * `estimateTokens`, so other callers import it from there as before.
 */

/** Rough estimate: 1 token ≈ 4 characters for English text. */
export const CHARS_PER_TOKEN = 4;

/**
 * Estimate the token count of a string.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}
