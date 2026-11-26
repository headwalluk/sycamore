/**
 * Locale module — single source of truth for locale resolution.
 *
 * Sycamore carries a BCP-47 locale tag (`en-GB`, `fr-FR`, `ar-EG`)
 * end-to-end so that:
 *
 *   - `web_search` (M23) can ask backends for the right region/language.
 *   - `web_fetch` can send an honest `Accept-Language` header.
 *   - User-facing date formatting uses `Intl.DateTimeFormat(locale)`.
 *   - Built-in user-facing placeholders (e.g. the "New conversation"
 *     title) appear in the operator's language.
 *   - The system prompt carries a one-line locale hint so the model
 *     produces responses in the appropriate language.
 *
 * Crucially this is **not** an i18n effort. Built-in prompts stay in
 * English — modern Claude-class models handle cross-language content
 * via English instructions fine. Locale is *data*, not UI translation.
 */

/** Documented hard fallback when nothing else is known. */
export const HARD_FALLBACK_LOCALE = "en-GB";

/**
 * Inputs to {@link resolveLocale}. Each field represents one rung of the
 * resolution chain; `undefined` / `null` means "this rung has no opinion,
 * fall through to the next".
 */
export interface LocaleResolutionInput {
  /** Locale set on the running task, if any. Highest precedence. */
  taskLocale?: string | null;
  /** Locale set on the chat conversation, if any. */
  conversationLocale?: string | null;
  /** Operator's global default from `agent.locale` in sycamore.toml. */
  globalLocale?: string | null;
  /** Host OS default parsed from `process.env.LANG` at startup. */
  hostLocale?: string | null;
}

/**
 * Walk the task → conversation → global → host OS → hard-fallback
 * chain and return the first valid BCP-47 tag. Caller-supplied tags are
 * trusted to be pre-validated (they came from config parse / DB write
 * paths which validate on the way in); we still filter out empty strings
 * defensively because a NULL-typed column can round-trip as `""` through
 * some adapters.
 */
export function resolveLocale(input: LocaleResolutionInput): string {
  return (
    nonEmpty(input.taskLocale) ??
    nonEmpty(input.conversationLocale) ??
    nonEmpty(input.globalLocale) ??
    nonEmpty(input.hostLocale) ??
    HARD_FALLBACK_LOCALE
  );
}

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Validate a BCP-47 language tag via `Intl.Locale`. Returns the
 * canonical form (e.g. `"en-gb"` → `"en-GB"`) or throws.
 *
 * We accept anything `Intl.Locale` accepts — the standard library's
 * implementation is authoritative. This deliberately covers region-only
 * subtags (`"en"`), full tags (`"en-GB"`), and script subtags
 * (`"zh-Hant-HK"`).
 */
export function validateBcp47(tag: string, context: string = "locale"): string {
  if (typeof tag !== "string" || tag.trim().length === 0) {
    throw new Error(`Invalid ${context}: value is empty or not a string.`);
  }
  const trimmed = tag.trim();
  try {
    const parsed = new Intl.Locale(trimmed);
    return parsed.baseName;
  } catch (err) {
    throw new Error(
      `Invalid ${context}: "${trimmed}" is not a valid BCP-47 language tag ` +
        `(${err instanceof Error ? err.message : String(err)}).`,
      { cause: err },
    );
  }
}

/**
 * Best-effort BCP-47 validation that returns `undefined` instead of
 * throwing. Used for sources we don't control — the host's `LANG`
 * env var, legacy DB rows written before validation existed.
 */
export function tryValidateBcp47(tag: string | undefined | null): string | undefined {
  if (tag === undefined || tag === null) return undefined;
  try {
    return validateBcp47(tag);
    // eslint-disable-next-line house/no-swallowed-catch -- an invalid tag reads as unset, by contract; the message only restates it
  } catch {
    return undefined;
  }
}

/**
 * Build the one-line locale hint injected into a dispatch's system
 * prompt. This is the only user-facing locale signal we give the model
 * — Sycamore's built-in prompts stay in English, the model decides
 * what language the *response* appears in based on this hint plus the
 * content of the conversation.
 *
 * Kept as an exported helper (rather than inlined) so chat, task, and
 * handler request builders all emit identical text — the prompt cache
 * is a shared resource and small wording drift across flows would cost
 * cache hits for no gain.
 */
export function buildLocaleHintText(locale: string): string {
  return (
    `The operator's locale is ${locale}. ` +
    `Produce user-facing content in the appropriate language and ` +
    `conventions for that locale unless the conversation context ` +
    `dictates otherwise.`
  );
}

/**
 * Parse a POSIX `LANG`-style string (e.g. `"en_GB.UTF-8"`, `"fr_FR@euro"`,
 * `"C"`) into a BCP-47 tag. Returns `undefined` for the POSIX
 * placeholders `C` and `POSIX`, or when the input is missing / empty /
 * unparseable.
 *
 *   "en_GB.UTF-8"  → "en-GB"
 *   "fr_FR"        → "fr-FR"
 *   "zh_Hant_HK"   → "zh-Hant-HK"
 *   "C" / "POSIX"  → undefined
 *   undefined / "" → undefined
 *
 * Strips the codeset suffix (`.UTF-8`) and modifier (`@euro`), replaces
 * `_` with `-`, then hands off to `Intl.Locale` for validation.
 */
export function parseLangString(lang: string | undefined | null): string | undefined {
  if (lang === undefined || lang === null) return undefined;
  const trimmed = lang.trim();
  if (trimmed.length === 0) return undefined;

  // POSIX placeholder locales carry no language information.
  if (trimmed === "C" || trimmed === "POSIX" || trimmed === "C.UTF-8") return undefined;

  // Strip @modifier and .codeset, normalise _ → -.
  const base = trimmed.split("@")[0]!.split(".")[0]!.replace(/_/g, "-");
  if (base.length === 0) return undefined;

  return tryValidateBcp47(base);
}
