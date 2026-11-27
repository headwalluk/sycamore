/**
 * Chat socket protocol types.
 *
 * Newline-delimited JSON over Unix socket. Each message is one JSON
 * object followed by \n. Client and server messages are discriminated
 * unions on the `type` field.
 */

import type { FormDefinition } from "../forms/definition.js";
import type { ContentBlock, CanonicalUsage } from "../providers/types.js";
import type { AvatarMime } from "../profile/avatar.js";
import type { CloseMemoryMode } from "../chat/conversation-close.js";

/**
 * Version of the chat-socket wire protocol — Sycamore's own
 * newline-delimited-JSON format defined in this file. A monotonic
 * integer, bumped whenever the message shapes below change in a way a
 * connecting client must adapt to. Sent in the `welcome` message so a
 * client (e.g. `sycamore-client`) can detect a server it is too old or
 * too new to talk to. Unrelated to the MCP spec version.
 */
export const CHAT_PROTOCOL_VERSION = 3;

/**
 * Optional features a daemon supports, by name, sent in
 * `welcome.agent.capabilities` (protocol 3 onwards). From protocol 3 a
 * new optional feature adds a name here instead of bumping
 * `CHAT_PROTOCOL_VERSION`; the version is kept for changes existing
 * clients must adapt to. Names are lowercase snake_case, and clients
 * ignore names they don't recognise.
 */
export const CHAT_CAPABILITIES = {
  /** `conversations` listing (protocol 2). */
  conversations: "conversations",
  /** `history` paging (protocol 2). */
  history: "history",
  /** `park` → `conversation_parked` (shipped after protocol 2 without a bump). */
  park: "park",
  /** `finalize` → `conversation_finalized`, with the `memory` choice. */
  finalize: "finalize",
  /** The `progress` opt-in on `chat`. */
  progress: "progress",
  /** `avatar` → `avatar_image`. Listed only when an avatar is configured. */
  avatar: "avatar",
  /** `locale` + `locale_source` on `welcome`, `history_page` and `new_conversation`. */
  locale: "locale",
  /**
   * `upload` → `upload_saved` (M55). Listed only when `[uploads] enabled`;
   * `welcome.agent.uploads` then carries the limits.
   */
  upload: "upload",
  /**
   * `attachments` on `response` and `history_page` records, and
   * `attachment_fetch` → `attachment_data` (M59). Listed only when
   * `[attachments] enabled`; `welcome.agent.attachments` then carries the limit.
   */
  attachments: "attachments",
  /**
   * Input forms: `client_hello`, `form` / `form_submit` / `form_status`, `form_request`, and
   * `pending_forms` on `history_page`. Listed only when `[forms] enabled`;
   * `welcome.agent.forms` then carries the expiry.
   */
  forms: "forms",
} as const;

export type ChatCapability = (typeof CHAT_CAPABILITIES)[keyof typeof CHAT_CAPABILITIES];

/**
 * Which rung of the locale-resolution chain a conversation's effective
 * locale came from: its own row, `[agent] locale`, the host OS, or the
 * hard fallback. Lets a client tell an explicit per-conversation
 * setting from an inherited default.
 */
export type LocaleSource = "conversation" | "global" | "host" | "fallback";

// ── Client → Server ──────────────────────────────────────────────

export interface ChatMessage {
  type: "chat";
  message: string;
  conversation_id?: string;
  /** Opt in to `progress` messages while the turn runs. */
  progress?: boolean;
}

/**
 * Start a fresh conversation. The reply comes at once; the conversation
 * being left is folded into short-term memory in the background, and
 * stays open. Nothing here closes a conversation: that's `finalize`.
 */
export interface NewConversationMessage {
  type: "new";
  /** The conversation the client is leaving; omit for the most recent socket one. */
  conversation_id?: string;
}

/**
 * Fold a conversation's live tail into short-term memory without
 * closing it, so it keeps its place in a client's switcher. Purely additive to the protocol: a client that never sends `park`
 * behaves exactly as before.
 */
export interface ParkConversationMessage {
  type: "park";
  /** Conversation to park; omit for the resumed / most-recent one. */
  conversation_id?: string;
}

/**
 * Close a named conversation, with a choice of what happens to its
 * unconsolidated tail: `fold` drains it into short-term memory (what
 * `new` does), `discard` keeps it out of memory for good. Unlike `new`,
 * this names its conversation and creates nothing.
 */
export interface FinalizeConversationMessage {
  type: "finalize";
  /** Required: the conversation to close. */
  conversation_id: string;
  /** Defaults to `fold`. */
  memory?: CloseMemoryMode;
}

export interface PingMessage {
  type: "ping";
}

export interface CaptureMessage {
  type: "capture";
  action: "on" | "off" | "flush" | "status";
}

export interface ModelsMessage {
  type: "models";
}

export interface SetModelMessage {
  type: "set_model";
  model: string;
  conversation_id?: string;
}

export interface InfoMessage {
  type: "info";
  conversation_id?: string;
}

/** Show the current conversation's model alias + resolved target. */
export interface ShowModelMessage {
  type: "show_model";
  conversation_id?: string;
}

export interface DreamMessage {
  type: "dream";
}

/**
 * Rename the current conversation. An omitted or empty `title` triggers
 * the on-demand auto-titler (re-summarise even if the conversation has
 * already been titled).
 */
export interface RenameMessage {
  type: "rename";
  conversation_id?: string;
  title?: string;
}

/**
 * Fetch a page of a conversation's historic messages, for seeding a client
 * UI (scrollback). Display-oriented, paged newest-first by turn sequence.
 * Added in protocol v2.
 */
export interface HistoryMessage {
  type: "history";
  /** Conversation to read; omit for the resumed / most-recent one. */
  conversation_id?: string;
  /** Page cursor: return turns with `sequence < before_sequence`. Omit for the newest page. */
  before_sequence?: number;
  /** Page size in turns; clamped to the server's maximum. */
  limit?: number;
}

/**
 * List the connecting contact's conversations (cross-surface), newest-first.
 * Scoped to the caller's own contact, so it never exposes another contact's
 * conversations. Added in protocol v2.
 */
export interface ConversationsMessage {
  type: "conversations";
  /** Page size; clamped to the server's maximum. */
  limit?: number;
  /** Page cursor: return conversations updated before this ISO-8601 timestamp. */
  before_updated_at?: string;
}

/** Fetch the agent's avatar image. Replied to with `avatar_image`. Protocol 3. */
export interface AvatarMessage {
  type: "avatar";
}

/**
 * Send the agent a file (M55, `upload` capability). The whole file in one
 * message, base64. Replied to with `upload_saved`, or `error` with wording
 * the client can show as it is. When `message` is present, a chat turn
 * follows exactly as for `chat`.
 */
/**
 * Fetch the bytes of a file the agent attached to a reply (M59,
 * `attachments` capability). Replied to with `attachment_data`, or an `error`
 * carrying the same `attachment_id`.
 */
export interface AttachmentFetchMessage {
  type: "attachment_fetch";
  /** Required: an attachment belongs to a conversation. */
  conversation_id: string;
  attachment_id: string;
}

export interface UploadMessage {
  type: "upload";
  /** Required: the file belongs to a conversation. */
  conversation_id: string;
  /** Only the name is used, never any path in it. */
  filename: string;
  /** Base64 of the file, no `data:` prefix. */
  data: string;
  /** Lowercase hex SHA-256 of the decoded bytes; a mismatch refuses the upload. */
  sha256: string;
  /** Optional words to go with the file; present → a chat turn follows. */
  message?: string;
  /** Opt in to `progress` messages for that turn. */
  progress?: boolean;
}

export type ClientMessage =
  | ChatMessage
  | NewConversationMessage
  | ParkConversationMessage
  | FinalizeConversationMessage
  | PingMessage
  | CaptureMessage
  | ModelsMessage
  | SetModelMessage
  | ShowModelMessage
  | InfoMessage
  | DreamMessage
  | RenameMessage
  | HistoryMessage
  | ConversationsMessage
  | AvatarMessage
  | UploadMessage
  | AttachmentFetchMessage
  | ClientHelloMessage
  | FormRequestMessage
  | FormSubmitMessage;

/**
 * What the client can do, sent once after `welcome`. Names the daemon doesn't know are ignored.
 * `forms` lets the agent's turns on this connection open forms. Answered by `client_hello_ack`.
 */
export interface ClientHelloMessage {
  type: "client_hello";
  capabilities: string[];
}

/** The person asks to open one of a helper's forms (`/setup <helper> …`); no model involved. */
export interface FormRequestMessage {
  type: "form_request";
  conversation_id: string;
  helper: string;
  /** Omit for the helper's only form. */
  form?: string;
  params?: Record<string, string>;
  /** Chosen by the client, opaque to the daemon; echoed on the `form` or `error` that answers. */
  request_id?: string;
}

/** The person's answer to a `form`. `values` only with `ok`. */
export interface FormSubmitMessage {
  type: "form_submit";
  conversation_id: string;
  form_id: string;
  result: "ok" | "cancelled";
  values?: Record<string, string | number | boolean>;
}

// ── Server → Client ──────────────────────────────────────────────

/** Describes the avatar without carrying it; the bytes come via `avatar`. */
export interface WelcomeAgentAvatar {
  /** Lowercase hex SHA-256 of the image bytes. Clients cache on it. */
  sha256: string;
  mime: AvatarMime;
  width: number;
  height: number;
  /** Size of the image file in bytes. */
  bytes: number;
}

/**
 * How the agent presents itself (protocol 3). The same for every
 * principal, so presentation data only. Optional fields are left out,
 * never sent as `null` or `""`, when the operator hasn't set them.
 */
export interface WelcomeAgent {
  /** The agent's identifier: its POSIX user, e.g. `"zee"`. */
  name: string;
  display_name?: string;
  tagline?: string;
  /** `#RRGGBB`. */
  accent_color?: string;
  avatar?: WelcomeAgentAvatar;
  /** Daemon release version, for display and diagnostics only. */
  sycamore_version?: string;
  capabilities: ChatCapability[];
  /** The upload limits (M55). Present only when the `upload` capability is. */
  uploads?: WelcomeAgentUploads;
  /** The attachment limit (M59). Present only when the `attachments` capability is. */
  attachments?: WelcomeAgentAttachments;
  /** How long a form waits for an answer. Present only when the `forms` capability is. */
  forms?: WelcomeAgentForms;
}

export interface WelcomeAgentForms {
  expiry_minutes: number;
}

/** The largest `attachment_data` a client may receive (M59). */
export interface WelcomeAgentAttachments {
  max_bytes: number;
}

/** What a client needs to set its file picker and size check (M55). */
export interface WelcomeAgentUploads {
  max_bytes: number;
  /** Lower case, no dot. */
  extensions: string[];
}

export interface WelcomeMessage {
  type: "welcome";
  /** Version of the chat-socket wire protocol — see `CHAT_PROTOCOL_VERSION`. */
  protocol_version: number;
  principal: string;
  principal_id: string;
  conversation_id: string | null;
  conversation_title: string | null;
  /**
   * Effective BCP-47 locale of the resumed conversation, or the
   * inherited default when there is none to resume.
   */
  locale: string;
  locale_source: LocaleSource;
  agent: WelcomeAgent;
}

/**
 * A file the agent attached to a reply (M59). The bytes aren't here: a client
 * fetches them with `attachment_fetch`. `mime` comes from Sycamore's own
 * table, by extension; clients use it as given and never sniff the content.
 */
export interface AttachmentInfo {
  id: string;
  filename: string;
  mime: string;
  size_bytes: number;
  /** Lowercase hex SHA-256 of the bytes. Clients can cache on it. */
  sha256: string;
  /** UTC ISO time the copy is deleted. */
  expires_at: string;
  /** True once the copy is gone; the file is listed but can't be fetched. */
  expired: boolean;
}

export interface ResponseMessage {
  type: "response";
  conversation_id: string;
  turn_id: string;
  content: ContentBlock[];
  /** Files attached during the turn (M59). Absent when there are none. */
  attachments?: AttachmentInfo[];
  stop_reason: string | null;
  model: string;
  provider: string;
  usage: CanonicalUsage;
  elapsed_ms: number;
}

/**
 * One step of a running `chat` turn, sent only when the `chat` message
 * set `progress: true`. Informational: the turn's outcome still arrives
 * as a single `response` (or `error`).
 */
export type ProgressMessage = {
  type: "progress";
  conversation_id: string;
  turn_id: string;
  /** 1-based provider round within the turn. */
  round: number;
} & (
  | { kind: "assistant_text"; text: string }
  | { kind: "tool_start"; tool_use_id: string; tool_name: string; input_summary: string }
  | {
      kind: "tool_end";
      tool_use_id: string;
      tool_name: string;
      is_error: boolean;
      elapsed_ms: number;
    }
);

export interface ErrorMessage {
  type: "error";
  message: string;
  /**
   * Set when the error answers an `attachment_fetch` (M59), so a client
   * fetching several files at once can tell which one failed.
   */
  attachment_id?: string;
  /**
   * The request this error answers: a `form_request`'s own `request_id` (when it sent one), or a
   * `form_submit`'s `form_id`. A client doesn't treat an error with one as the end of a chat turn.
   */
  request_id?: string;
}

/** A form waiting for an answer, listed in `client_hello_ack`. */
export interface PendingFormSummary {
  form_id: string;
  conversation_id: string;
  conversation_title: string | null;
  /** The form's title. */
  title: string;
  /** UTC ISO. */
  expires_at: string;
}

/**
 * The reply to `client_hello`: the capabilities the daemon accepted for this connection, which
 * apply to every message sent after the hello. With `forms`, every form waiting in the contact's
 * conversations.
 */
export interface ClientHelloAckMessage {
  type: "client_hello_ack";
  capabilities: string[];
  /** Present when `forms` was accepted. */
  pending_forms?: PendingFormSummary[];
}

/** Who asked for a form, written by the daemon, never by the agent. */
export interface FormAskedBy {
  agent_name: string;
  conversation_title: string | null;
  /** Set for a helper's own form. */
  helper?: string;
}

/**
 * A form to show the person. Sent to every connection of the contact that sent `client_hello`
 * with `forms`: after the turn that opened it, or when a `form_request` opened it.
 */
export interface FormMessage {
  type: "form";
  form_id: string;
  conversation_id: string;
  /** UTC ISO. */
  expires_at: string;
  definition: FormDefinition;
  asked_by: FormAskedBy;
  /** Every field: field name → the daemon's line saying where the answer goes. */
  destinations: Record<string, string>;
  /** On the copy that answers a `form_request` carrying one: that request's id. */
  request_id?: string;
}

export const FORM_REPLY_STATUS = {
  submitted: "submitted",
  cancelled: "cancelled",
  expired: "expired",
  alreadyAnswered: "already_answered",
  invalid: "invalid",
} as const;
export type FormReplyStatus = (typeof FORM_REPLY_STATUS)[keyof typeof FORM_REPLY_STATUS];

/**
 * The outcome of a `form_submit` to the connection that sent it, and, when the form closes
 * (submitted, cancelled, expired), the same news to every other forms connection of the contact.
 */
export interface FormStatusMessage {
  type: "form_status";
  form_id: string;
  conversation_id: string;
  status: FormReplyStatus;
  /** With `invalid`: field name → what's wrong. The form stays open. */
  errors?: Record<string, string>;
  /** True when a chat turn has started on this connection and its `response` will follow. */
  turn: boolean;
}

export interface PongMessage {
  type: "pong";
}

export interface NewConversationAck {
  type: "new_conversation";
  conversation_id: string;
  /** Inherited default; a fresh conversation has no locale of its own. */
  locale: string;
  locale_source: LocaleSource;
}

/**
 * Sent when a fold of a conversation's tail into memory starts (a multi-second
 * LLM call), only when there's a tail. For `park` and `finalize` it comes
 * before the reply; for `new` it comes after `new_conversation`, which is sent
 * at once while the conversation being left folds in the background.
 */
export interface FinalizingMessage {
  type: "finalizing";
  conversation_id: string;
}

/**
 * Reply to `park`. `parked: false` means there was nothing above the
 * watermark to fold in — a successful no-op, not a failure. A drain
 * that was attempted and failed comes back as an `error` instead, so a
 * client never renders a failed park as "nothing to do".
 */
export interface ConversationParkedMessage {
  type: "conversation_parked";
  conversation_id: string;
  conversation_title: string | null;
  parked: boolean;
  turns_parked: number;
}

/**
 * Reply to `finalize`. Exactly one of the two counts can be non-zero,
 * matching `memory`; both zero means there was no tail to deal with. A
 * fold that was attempted and failed comes back as an `error` instead,
 * and the conversation stays open.
 */
export interface ConversationFinalizedMessage {
  type: "conversation_finalized";
  conversation_id: string;
  conversation_title: string | null;
  memory: CloseMemoryMode;
  turns_folded: number;
  turns_discarded: number;
}

export interface CaptureStatusMessage {
  type: "capture_status";
  enabled: boolean;
  file_count: number;
  directory: string;
}

export interface ModelsListMessage {
  type: "models_list";
  aliases: Array<{ name: string; target: string }>;
  current: string | null;
}

export interface ModelSetMessage {
  type: "model_set";
  model: string;
  resolved: string;
}

/** Reply to `show_model` — the current alias + resolved target. */
export interface ModelShowMessage {
  type: "model_show";
  conversation_id: string | null;
  alias: string | null;
  resolved: string | null;
}

export interface DreamResultMessage {
  type: "dream_result";
  dreamed: boolean;
  files_processed: number;
  long_term_updated: boolean;
  core_updated: boolean;
  bio_updates: string[];
  /**
   * Contact slugs whose `metadata.headline` was regenerated by the
   * dream's post-bio sweep. Empty when no bios changed and every
   * cached headline was up to date.
   */
  headlines_regenerated: string[];
  duration_ms: number;
}

export interface InfoResponseMessage {
  type: "info_response";
  conversation_id: string | null;
  conversation_title: string | null;
  model_alias: string | null;
  model_resolved: string | null;
  turn_count: number;
  estimated_tokens: number;
  consolidation_watermark: number;
  consolidation_threshold: number;
  /**
   * Resolved BCP-47 locale used for this conversation's dispatches.
   * `locale_source` names which rung of the resolution chain it came
   * from ("conversation" | "global" | "host" | "fallback"), so the
   * operator can see whether the value is an explicit per-conversation
   * override or an inherited default.
   */
  locale: string;
  locale_source: LocaleSource;
}

/**
 * Emitted when the conversation title changes — either from the
 * post-turn auto-titler (`source: "auto"`) or from an explicit
 * `/rename` invocation from the CLI (`source: "manual"` when the
 * operator supplied a title, `source: "auto"` when they asked us to
 * re-summarise on demand).
 */
export interface ConversationRenamedMessage {
  type: "conversation_renamed";
  conversation_id: string;
  title: string;
  source: "auto" | "manual";
}

/**
 * One historic message for display. Mirrors the live `response` shape
 * (`content` is a `ContentBlock[]`) so a client reuses a single renderer. A
 * turn yields a `user` record (when it carried a human prompt) followed by an
 * `assistant` record. Content is the *raw* stored blocks — what was actually
 * said — not the compressed summaries used for provider context.
 */
export interface HistoryRecord {
  role: "user" | "assistant";
  content: ContentBlock[];
  sequence: number;
  turn_id: string;
  created_at: string;
  /** Assistant records only: the model / provider that produced the reply. */
  model?: string;
  provider?: string;
  /** Assistant records only: files attached during the turn (M59). */
  attachments?: AttachmentInfo[];
}

/**
 * A page of historic messages, oldest-first within the page. Fetch older
 * messages by re-requesting with `before_sequence = oldest_sequence`.
 * Added in protocol v2.
 */
export interface HistoryPageMessage {
  type: "history_page";
  conversation_id: string;
  /**
   * Effective locale of this conversation. A client switching
   * conversations fetches history, so this is how it learns the new
   * conversation's locale.
   */
  locale: string;
  locale_source: LocaleSource;
  messages: HistoryRecord[];
  /** True when older messages exist before this page. */
  has_more: boolean;
  /** Smallest turn sequence in this page — the next-older-page cursor; null if empty. */
  oldest_sequence: number | null;
  /** Forms waiting for an answer in this conversation, for a client that declared `forms`. */
  pending_forms?: FormMessage[];
}

/** A conversation as shown in a client's list / switcher. */
export interface ConversationSummary {
  id: string;
  title: string | null;
  updated_at: string;
  model_alias: string;
  turn_count: number;
}

/** Added in protocol v2. */
export interface ConversationsListMessage {
  type: "conversations_list";
  conversations: ConversationSummary[];
  /** True when older conversations exist before this page. */
  has_more: boolean;
}

/**
 * Reply to `avatar`. `avatar` is `null` when none is configured, which is
 * not an error. The `sha256` matches `welcome.agent.avatar.sha256` for
 * the same daemon run.
 */
export interface AvatarImageMessage {
  type: "avatar_image";
  avatar: {
    sha256: string;
    mime: AvatarMime;
    width: number;
    height: number;
    /** Base64 of the image file, no `data:` prefix. */
    data: string;
  } | null;
}

/**
 * Reply to `upload` (M55): the file is scanned and saved. Sent before any
 * turn starts, so a client can show the file as delivered while the agent
 * is still thinking.
 */
export interface UploadSavedMessage {
  type: "upload_saved";
  conversation_id: string;
  upload_id: string;
  /** The name it was saved under, which may differ from the one sent. */
  filename: string;
  saved_path: string;
  size_bytes: number;
}

/** Reply to `attachment_fetch` (M59): the file's bytes. */
export interface AttachmentDataMessage {
  type: "attachment_data";
  conversation_id: string;
  attachment_id: string;
  filename: string;
  mime: string;
  sha256: string;
  /** Base64 of the file, no `data:` prefix. */
  data: string;
}

export type ServerMessage =
  | WelcomeMessage
  | ResponseMessage
  | ProgressMessage
  | ErrorMessage
  | PongMessage
  | NewConversationAck
  | ConversationParkedMessage
  | ConversationFinalizedMessage
  | FinalizingMessage
  | CaptureStatusMessage
  | ModelsListMessage
  | ModelSetMessage
  | ModelShowMessage
  | InfoResponseMessage
  | DreamResultMessage
  | ConversationRenamedMessage
  | HistoryPageMessage
  | ConversationsListMessage
  | AvatarImageMessage
  | UploadSavedMessage
  | AttachmentDataMessage
  | FormMessage
  | FormStatusMessage
  | ClientHelloAckMessage;
