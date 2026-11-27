/**
 * Runtime validation of client → server socket messages.
 *
 * `JSON.parse` returns whatever the client sent. The socket handlers
 * trust the shapes in `types.ts`, so a line has to pass through here
 * before it reaches them: a `null`, a number, or a `chat` whose
 * `message` is a number would otherwise throw inside the handler.
 *
 * This checks the envelope and the type of every field a handler uses
 * without checking it again. Three message types (`finalize`, `upload`
 * and `attachment_fetch`) already validate their own fields with
 * specific errors clients rely on, so only their `conversation_id` type
 * is checked here (the ownership gate reads it before the handler runs).
 */

import type { ClientMessage } from "./types.js";
import { rethrowUnlessSyntaxError } from "../lib/expected-errors.js";

export type ParsedClientMessage =
  { ok: true; message: ClientMessage } | { ok: false; error: string };

/** The kind of value an optional or required field must hold. */
/** `list` is a list of strings; `object` a plain JSON object. */
type FieldKind = "string" | "number" | "boolean" | "list" | "object";

interface FieldRule {
  kind: FieldKind;
  isRequired: boolean;
}

/** Field rules per message type. A type with no fields maps to `{}`. */
const MESSAGE_FIELDS: Record<ClientMessage["type"], Record<string, FieldRule>> = {
  chat: {
    message: { kind: "string", isRequired: true },
    conversation_id: { kind: "string", isRequired: false },
    progress: { kind: "boolean", isRequired: false },
  },
  new: { conversation_id: { kind: "string", isRequired: false } },
  park: { conversation_id: { kind: "string", isRequired: false } },
  finalize: { conversation_id: { kind: "string", isRequired: false } },
  ping: {},
  capture: { action: { kind: "string", isRequired: true } },
  models: {},
  set_model: {
    model: { kind: "string", isRequired: true },
    conversation_id: { kind: "string", isRequired: false },
  },
  show_model: { conversation_id: { kind: "string", isRequired: false } },
  info: { conversation_id: { kind: "string", isRequired: false } },
  dream: {},
  rename: {
    conversation_id: { kind: "string", isRequired: false },
    title: { kind: "string", isRequired: false },
  },
  history: {
    conversation_id: { kind: "string", isRequired: false },
    before_sequence: { kind: "number", isRequired: false },
    limit: { kind: "number", isRequired: false },
  },
  conversations: {
    limit: { kind: "number", isRequired: false },
    before_updated_at: { kind: "string", isRequired: false },
  },
  avatar: {},
  upload: { conversation_id: { kind: "string", isRequired: false } },
  attachment_fetch: { conversation_id: { kind: "string", isRequired: false } },
  client_hello: { capabilities: { kind: "list", isRequired: true } },
  form_request: {
    conversation_id: { kind: "string", isRequired: true },
    helper: { kind: "string", isRequired: true },
    form: { kind: "string", isRequired: false },
    params: { kind: "object", isRequired: false },
    request_id: { kind: "string", isRequired: false },
  },
  form_submit: {
    conversation_id: { kind: "string", isRequired: true },
    form_id: { kind: "string", isRequired: true },
    result: { kind: "string", isRequired: true },
    values: { kind: "object", isRequired: false },
  },
};

function isKnownType(value: string): value is ClientMessage["type"] {
  return Object.hasOwn(MESSAGE_FIELDS, value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKind(value: unknown, kind: FieldKind): boolean {
  let isKind: boolean;
  if (kind === "number") {
    isKind = typeof value === "number" && Number.isFinite(value);
  } else if (kind === "list") {
    isKind = Array.isArray(value) && value.every((item) => typeof item === "string");
  } else if (kind === "object") {
    isKind = typeof value === "object" && value !== null && !Array.isArray(value);
  } else {
    isKind = typeof value === kind;
  }
  return isKind;
}

/**
 * Parse one newline-delimited line into a validated client message, or
 * say what's wrong with it. Never throws.
 */
export function parseClientMessage(raw: string): ParsedClientMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // Not logged: the caller logs every refusal this function returns.
    rethrowUnlessSyntaxError(error);
    return { ok: false, error: "Invalid JSON" };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: "A message must be a JSON object" };
  }
  const type = parsed.type;
  if (typeof type !== "string") {
    return { ok: false, error: "A message needs a string type" };
  }
  if (!isKnownType(type)) {
    return { ok: false, error: "Unknown message type" };
  }

  const rules = MESSAGE_FIELDS[type];
  let fieldError: string | undefined;
  for (const [field, rule] of Object.entries(rules)) {
    const value = parsed[field];
    if (value === undefined && rule.isRequired) {
      fieldError = `${type}: ${field} is required`;
    } else if (value !== undefined && !hasKind(value, rule.kind)) {
      fieldError = `${type}: ${field} must be a ${rule.kind}`;
    }
    if (fieldError !== undefined) break;
  }

  // The checks above establish the fields the handlers rely on; the
  // remaining fields of finalize/upload/attachment_fetch are checked by
  // their handlers.
  return fieldError === undefined
    ? { ok: true, message: parsed as unknown as ClientMessage }
    : { ok: false, error: fieldError };
}
