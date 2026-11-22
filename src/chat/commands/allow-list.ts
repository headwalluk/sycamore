/**
 * Per-surface slash-command allow-list + help metadata.
 *
 * Each surface exposes a subset of the full command vocabulary. The
 * adapter checks `isIntentAllowed` before dispatching; the
 * dispatcher's `/help` handler reads `helpCommandsFor(surface)` so the
 * rendered list is surface-scoped. The chat socket ("cli") is the only
 * surface now that WhatsApp is gone.
 *
 * Added in M26.2.
 */

import type { ExecutableIntentKind, Intent, IntentKind, Surface } from "./types.js";

// ── Allow-lists ────────────────────────────────────────────────────

const CLI_ALLOWED: readonly ExecutableIntentKind[] = [
  "info",
  "new",
  "park",
  "dream",
  "models",
  "show_model",
  "set_model",
  "rename",
  "capture",
  "quit",
  "help",
] as const;

const ALLOW_LISTS: Record<Surface, readonly ExecutableIntentKind[]> = {
  cli: CLI_ALLOWED,
};

/** Kinds that can run on a given surface. Error kinds (unknown/invalid) always pass through. */
export function allowedIntentKinds(surface: Surface): readonly ExecutableIntentKind[] {
  return ALLOW_LISTS[surface];
}

/**
 * Is this intent allowed on this surface? `unknown` and `invalid`
 * intents (parse errors) are always considered "allowed" in the
 * sense that the adapter should still run them through the
 * dispatcher, which will return a surface-appropriate ErrorResult.
 * Any executable intent not on the surface's list is rejected.
 */
export function isIntentAllowed(intent: Intent, surface: Surface): boolean {
  if (intent.kind === "unknown" || intent.kind === "invalid") return true;
  return (ALLOW_LISTS[surface] as readonly IntentKind[]).includes(intent.kind);
}

// ── Help metadata ──────────────────────────────────────────────────

/**
 * Metadata for one command as rendered by `/help`. The same entries
 * are used by the CLI formatter.
 */
export interface HelpCommand {
  name: string;
  usage: string;
  description: string;
}

const COMMAND_HELP: Record<ExecutableIntentKind, HelpCommand> = {
  info: { name: "info", usage: "/info", description: "Show current conversation details" },
  new: { name: "new", usage: "/new", description: "Start a new conversation" },
  park: {
    name: "park",
    usage: "/park",
    description: "Fold this conversation into memory, leaving it open",
  },
  dream: {
    name: "dream",
    usage: "/dream",
    description: "Run dream consolidation (short-term → long-term)",
  },
  models: { name: "models", usage: "/models", description: "List available models and aliases" },
  show_model: {
    name: "model",
    usage: "/model",
    description: "Show the current model alias and resolved target",
  },
  set_model: {
    name: "model",
    usage: "/model <alias-or-provider/model>",
    description: "Switch the model used for this conversation",
  },
  rename: {
    name: "rename",
    usage: "/rename [title]",
    description: "Rename the conversation (no arg = auto-summarise)",
  },
  capture: {
    name: "capture",
    usage: "/capture [on|off|flush|status]",
    description: "Toggle LLM request/response capture",
  },
  quit: { name: "quit", usage: "/quit", description: "Exit the chat" },
  help: { name: "help", usage: "/help", description: "Show this help" },
};

/**
 * Help entries for the given surface, in the order they should be
 * rendered. `show_model` and `set_model` share the `model` verb, so
 * surfaces that allow both collapse the pair into a single entry.
 */
export function helpCommandsFor(surface: Surface): readonly HelpCommand[] {
  const allowed = ALLOW_LISTS[surface];
  const entries: HelpCommand[] = [];
  const seenNames = new Set<string>();

  for (const kind of allowed) {
    const help = COMMAND_HELP[kind];
    if (seenNames.has(help.name)) continue;
    seenNames.add(help.name);

    // If both show_model and set_model are allowed, merge the usage
    // into one entry so /help reads naturally.
    if (
      (kind === "show_model" || kind === "set_model") &&
      allowed.includes("show_model") &&
      allowed.includes("set_model")
    ) {
      entries.push({
        name: "model",
        usage: "/model [alias-or-provider/model]",
        description: "Show or switch the model used for this conversation",
      });
      continue;
    }

    entries.push(help);
  }

  return entries;
}
