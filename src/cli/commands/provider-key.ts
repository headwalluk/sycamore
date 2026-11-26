/**
 * `sycamore provider set-key <provider>`: put a built-in provider's API key
 * into `sycamore.toml` without an editor.
 *
 * For scripted installs (the Podman setup hands the key over as a Podman
 * secret at `/run/secrets/<name>`) and, later, the onboard wizard. The key
 * comes from a file or stdin, never from an argument, so it can't land in
 * shell history or a process listing, and it's never printed, not even in
 * an error.
 *
 * The edit is deliberately narrow, because the operator's TOML is full of
 * comments that a parse-and-reserialise would lose:
 *
 *   - No active `[providers.<name>]` table: append one at the end.
 *   - The table exists with no `api_key`: add the line under its header.
 *   - The table has an `api_key`: refuse, unless `--replace`, which swaps
 *     that one line.
 *
 * Then the result is parsed, both raw and through Sycamore's own validation,
 * and must hold exactly the new key. If it doesn't (an unusual layout, such
 * as dotted keys or an inline table), nothing is written and the operator is
 * told to edit the file by hand. The file is replaced atomically and stays
 * mode 0600.
 *
 * Imports nothing that reaches `src/config/index.ts` or the logger: like
 * init, this runs before the daemon's config is known to load.
 */

import { readFileSync, statSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import { parseTomlConfig } from "../../config/toml.js";
import { FILE_PERMISSIONS, PERMISSION_BITS_MASK } from "../../constants.js";
import { atomicWriteFileSync } from "../../lib/atomic-write.js";
import { tomlBasicString } from "../onboard/toml.js";
import { rethrowUnlessErrno } from "../../lib/expected-errors.js";

/** Providers built into Sycamore, configured by an `api_key` alone. */
export const KEYED_PROVIDERS = ["anthropic", "openrouter"] as const;
export type KeyedProvider = (typeof KEYED_PROVIDERS)[number];

/** The TOML must be owner-writable to be changed (0400 is valid, but read-only). */
const TOML_MODE = FILE_PERMISSIONS.ENV_RECOMMENDED_MODE;
const API_KEY_LINE = /^\s*api_key\s*=/;
const ADDED_BY_MARKER = "# ── Added by `sycamore provider set-key` ──";

export function isKeyedProvider(name: string): name is KeyedProvider {
  return (KEYED_PROVIDERS as readonly string[]).includes(name);
}

/**
 * Tidy a key read from a file or stdin: drop the trailing newline (and any
 * surrounding whitespace), then refuse anything that can't be a real key.
 * The messages never include the key.
 */
export function cleanKey(input: string): string {
  const key = input.trim();
  if (key.length === 0) {
    throw new Error("the key is empty");
  }
  for (const character of key) {
    const isWhitespace = /\s/.test(character);
    const isControl = character.charCodeAt(0) < 0x20;
    if (isWhitespace || isControl) {
      throw new Error("the key has a space, line break or control character in it");
    }
  }
  return key;
}

export const SET_KEY_OUTCOME = {
  added: "added",
  replaced: "replaced",
} as const;
export type SetKeyOutcome = (typeof SET_KEY_OUTCOME)[keyof typeof SET_KEY_OUTCOME];

/** The provider's `api_key` in a raw parse, if it has one. */
function rawApiKey(raw: Record<string, unknown>, provider: string): unknown {
  const providers = raw.providers as Record<string, unknown> | undefined;
  const table = providers?.[provider] as Record<string, unknown> | undefined;
  return table?.api_key;
}

/** Whether Sycamore's own config parse accepts the text. */
function loadsCleanly(text: string): boolean {
  try {
    parseTomlConfig(text);
    return true;
    // eslint-disable-next-line house/no-swallowed-catch -- the message can quote a line holding an API key
  } catch {
    // The parse error can quote the offending line, which may hold a key,
    // so callers report a generic message and point at `sycamore doctor`.
    return false;
  }
}

/**
 * Return `text` with the provider's key set. Pure: no disk access. Throws,
 * with a message that never includes the key, when it can't be done safely.
 */
export function withProviderKey(
  text: string,
  provider: KeyedProvider,
  key: string,
  replace: boolean,
): { text: string; outcome: SetKeyOutcome } {
  let raw: Record<string, unknown>;
  try {
    raw = parseToml(text) as Record<string, unknown>;
    // eslint-disable-next-line house/no-swallowed-catch -- the message can quote a line holding an API key
  } catch {
    throw new Error("sycamore.toml doesn't parse as it is. Run `sycamore doctor` to see why.");
  }
  if (!loadsCleanly(text)) {
    throw new Error("sycamore.toml doesn't load as it is. Run `sycamore doctor` to see why.");
  }

  const hasKey = rawApiKey(raw, provider) !== undefined;
  if (hasKey && !replace) {
    throw new Error(`[providers.${provider}] already has an api_key. Pass --replace to change it.`);
  }

  const keyLine = `api_key = ${tomlBasicString(key)}`;
  const lines = text.split("\n");
  const header = `[providers.${provider}]`;
  const headerIndex = lines.findIndex((line) => line.trim() === header);

  if (headerIndex === -1) {
    const needsNewline = text.length > 0 && !text.endsWith("\n");
    const block = ["", ADDED_BY_MARKER, "", header, keyLine, ""].join("\n");
    const appended = `${text}${needsNewline ? "\n" : ""}${block}`;
    return { text: verified(appended, provider, key), outcome: SET_KEY_OUTCOME.added };
  }

  // The table runs until the next table header.
  let sectionEnd = lines.length;
  for (let index = headerIndex + 1; index < lines.length; index++) {
    if (lines[index]?.trim().startsWith("[")) {
      sectionEnd = index;
      break;
    }
  }
  let keyIndex = -1;
  for (let index = headerIndex + 1; index < sectionEnd; index++) {
    if (API_KEY_LINE.test(lines[index] ?? "")) {
      keyIndex = index;
      break;
    }
  }

  if (keyIndex === -1) {
    lines.splice(headerIndex + 1, 0, keyLine);
  } else {
    lines[keyIndex] = keyLine;
  }
  const outcome = hasKey ? SET_KEY_OUTCOME.replaced : SET_KEY_OUTCOME.added;
  return { text: verified(lines.join("\n"), provider, key), outcome };
}

/** Check the edited text holds exactly the new key and still loads. */
function verified(text: string, provider: string, key: string): string {
  const cantEdit =
    `couldn't set the key safely: [providers.${provider}] is laid out in a way ` +
    "this command doesn't edit (dotted keys or an inline table?). Edit sycamore.toml by hand.";
  let raw: Record<string, unknown>;
  try {
    raw = parseToml(text) as Record<string, unknown>;
    // eslint-disable-next-line house/no-swallowed-catch -- the message can quote a line holding an API key
  } catch {
    throw new Error(cantEdit);
  }
  if (rawApiKey(raw, provider) !== key || !loadsCleanly(text)) {
    throw new Error(cantEdit);
  }
  return text;
}

export interface SetProviderKeyOptions {
  tomlPath: string;
  provider: string;
  /** The key as read from the file or stdin, before tidying. */
  keyInput: string;
  replace: boolean;
}

/** Set the key in the file. Throws with a key-free message on any problem. */
export function setProviderKey(opts: SetProviderKeyOptions): SetKeyOutcome {
  if (!isKeyedProvider(opts.provider)) {
    throw new Error(
      `"${opts.provider}" isn't a built-in provider. Choose one of: ${KEYED_PROVIDERS.join(", ")}.`,
    );
  }

  let mode: number;
  try {
    mode = statSync(opts.tomlPath).mode & PERMISSION_BITS_MASK;
  } catch (error) {
    rethrowUnlessErrno(error, "ENOENT");
    throw new Error(`${opts.tomlPath} doesn't exist. Run \`sycamore init\` first.`, {
      cause: error,
    });
  }
  if (mode !== TOML_MODE) {
    const want = `0${TOML_MODE.toString(8)}`;
    const got = `0${mode.toString(8)}`;
    throw new Error(
      `${opts.tomlPath} is mode ${got}; it must be ${want} to be changed. Fix: chmod ${want} ${opts.tomlPath}`,
    );
  }

  const key = cleanKey(opts.keyInput);
  const original = readFileSync(opts.tomlPath, "utf-8");
  const { text, outcome } = withProviderKey(original, opts.provider, key, opts.replace);
  atomicWriteFileSync(opts.tomlPath, text, { mode: TOML_MODE });
  return outcome;
}
