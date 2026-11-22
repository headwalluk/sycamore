/**
 * Shared name validation for the secrets subsystem. Called by the
 * admin CLI and the secret tools. Backends don't validate — they
 * trust their input — so this is the single gate between operator
 * (or LLM) input and storage.
 */

/**
 * Names must be lowercase alphanumeric + underscore + dash, starting
 * with alphanumeric. Rejects path-escape sequences (`../`) and other
 * shell-dangerous characters (spaces, dots, quotes, etc.).
 *
 * Two naming styles are both legal: snake_case (`vulnz_password`,
 * `socials_token`, `brave_search_key`) and kebab-case
 * (`sycamore-ai-website`, `wordpress-app-password`). Pick whichever
 * feels natural for the source system — mix within one installation
 * if you like; validation doesn't care.
 */
export const SECRET_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** Arbitrary-but-generous upper bound. Stops absurd input sizes. */
export const SECRET_NAME_MAX_LENGTH = 128;

export function validateSecretName(name: string): void {
  if (name.length === 0) {
    throw new Error("Secret name is empty.");
  }
  if (name.length > SECRET_NAME_MAX_LENGTH) {
    throw new Error(`Secret name is too long (${name.length} > ${SECRET_NAME_MAX_LENGTH}).`);
  }
  if (!SECRET_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid secret name "${name}". Names must match ${String(SECRET_NAME_PATTERN)} ` +
        `— lowercase alphanumeric, underscore, and dash, starting with alphanumeric. ` +
        `Snake_case or kebab-case both work; e.g. "vulnz_password", ` +
        `"sycamore-ai-website", "brave-search-key".`,
    );
  }
}
