/**
 * Parse a raw text line into a slash-command Intent.
 *
 * Pure — no I/O, no context. Text in, tagged-union Intent out. Unknown
 * verbs and malformed usages return `unknown` / `invalid` variants so
 * caller-surfaces can render them in their own voice rather than
 * having this module decide how an error should look.
 *
 * Grammar:
 *   /verb [arg-token ...]
 *
 * Whitespace is split via `\s+`. Leading/trailing whitespace on the
 * whole line is stripped. Verb is case-folded; argument casing is
 * preserved (e.g. model aliases, titles).
 *
 * Added in M26.
 */

import type { CaptureAction, Intent } from "./types.js";

const CAPTURE_ACTIONS: readonly CaptureAction[] = ["on", "off", "flush", "status"];

/**
 * Parse a single line of operator input into an Intent.
 *
 * The leading `/` is required — the caller is responsible for
 * deciding that a given line is a slash-command candidate before
 * invoking the parser. A line without `/` returns an `invalid`
 * intent so mis-dispatched callers get an explicit error rather
 * than a silent fall-through.
 */
export function parseSlashCommand(text: string): Intent {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) {
    return {
      kind: "invalid",
      cmd: "",
      reason: "Not a slash command (must start with '/').",
    };
  }
  const body = trimmed.slice(1);
  if (body.length === 0) {
    return { kind: "invalid", cmd: "", reason: "Empty slash command." };
  }

  const parts = body.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1);

  switch (cmd) {
    case "info":
      return { kind: "info" };
    case "new":
      return { kind: "new" };
    case "park":
      return { kind: "park" };
    case "dream":
      return { kind: "dream" };
    case "models":
      return { kind: "models" };
    case "help":
      return { kind: "help" };

    case "quit":
    case "exit":
    case "q":
      return { kind: "quit" };

    case "model": {
      const model = args.join(" ").trim();
      if (model.length === 0) return { kind: "show_model" };
      return { kind: "set_model", model };
    }

    case "rename": {
      const title = args.join(" ").trim();
      if (title.length === 0) return { kind: "rename" };
      return { kind: "rename", title };
    }

    case "capture": {
      const action = (args[0] ?? "status").toLowerCase();
      if (!CAPTURE_ACTIONS.includes(action as CaptureAction)) {
        return {
          kind: "invalid",
          cmd: "capture",
          reason: `Usage: /capture [${CAPTURE_ACTIONS.join("|")}]`,
        };
      }
      return { kind: "capture", action: action as CaptureAction };
    }

    default:
      return { kind: "unknown", cmd };
  }
}
