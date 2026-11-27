# Sycamore chat-socket protocol: server messages

Every message the daemon can emit, in alphabetical order by `type`. For each: the JSON schema, an example, when the daemon emits it, and how a client should interpret each field.

For framing / transport / authentication see [overview.md](./overview.md). For the client messages these reply to see [client-messages.md](./client-messages.md).

A reminder on naming: top-level field names are `snake_case` throughout this protocol. The only exception is `usage` (inside a server `response`), which uses `camelCase`, see [overview.md §"Wire-format wart"](./overview.md#wire-format-wart-naming-convention).

---

## `attachment_data`

Reply to [`attachment_fetch`](./client-messages.md#attachment_fetch): the bytes of a file the agent attached. Added in v0.69.0 (`attachments` capability).

### Schema

```ts
{
  type: "attachment_data";
  conversation_id: string;
  attachment_id: string;
  filename: string;
  mime: string; // from Sycamore's own table, by extension
  sha256: string; // lowercase hex SHA-256 of the decoded bytes
  data: string; // the whole file, base64, no `data:` prefix
}
```

- `mime`: the same as in the attachment's entry. **Use it as given and never sniff the content.** Build the download or the inline view from a `Blob` of this type. Show images inline; never render a text type (`text/markdown`, `text/plain`, `text/csv`) as HTML, except through a sanitising Markdown renderer.
- `sha256`: the daemon checked the file against this before sending. A client can check it again after decoding, and cache on it.

### Example

```json
{
  "type": "attachment_data",
  "conversation_id": "01HXYZ...",
  "attachment_id": "att_5d0c…",
  "filename": "robot.png",
  "mime": "image/png",
  "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "data": "iVBORw0KGgoAAAANSUhEUgAA…"
}
```

---

## `avatar_image`

Reply to [`avatar`](./client-messages.md#avatar). Carries the agent's avatar image, or `null` when none is configured. Added in protocol 3.

### Schema

```ts
{
  type: "avatar_image";
  avatar: {
    sha256: string; // same digest as welcome.agent.avatar.sha256
    mime: "image/png" | "image/jpeg" | "image/webp";
    width: number; // pixels
    height: number; // pixels
    data: string; // base64 of the image file, no data: prefix
  } | null;
}
```

- `avatar: null` means no avatar is configured. It is not an error, so there's no `error` message to match.
- `sha256` is the lowercase hex SHA-256 of the decoded `data`, and matches the digest in `welcome.agent.avatar` for the same daemon run. The daemon reads the file once at startup, so the two can't disagree. Discard the image if they do.
- The image is square, 64 to 1024 pixels, at most 256 KB, and always PNG, JPEG or WebP (never SVG). The daemon checks this at startup, but a client serving the image from a web origin should check it again rather than trust the daemon.
- Every principal gets the same image.

### Example

```json
{
  "type": "avatar_image",
  "avatar": {
    "sha256": "9f2c…",
    "mime": "image/png",
    "width": 256,
    "height": 256,
    "data": "iVBORw0KGgo…"
  }
}
```

---

## `capture_status`

Reply to every variant of [`capture`](./client-messages.md#capture). Reports the per-connection enabled flag plus the captures directory and how many `*.json` files it currently holds.

### Schema

```ts
{
  type: "capture_status";
  enabled: boolean;
  file_count: number;
  directory: string;
}
```

- `enabled`: whether _this connection_ is currently capturing.
- `file_count`: total `*.json` files in `directory`. Each captured turn writes two files (request + response), so `file_count` is roughly `2 × turns_captured` for a single connection, or higher when multiple connections share the directory.
- `directory`: absolute path on the daemon host. The client cannot read these files directly unless it has filesystem access to the daemon's host. Display the path for the operator to inspect.

### Example

```json
{
  "type": "capture_status",
  "enabled": true,
  "file_count": 12,
  "directory": "/home/sycamore/.sycamore/captures"
}
```

---

## `client_hello_ack`

The reply to [`client_hello`](./client-messages.md#client_hello). The capabilities it lists apply to every message the client sends after it, so a client that waits for the ack before sending anything else knows, for example, that its next `chat` can open forms.

### Schema

```ts
{
  type: "client_hello_ack";
  capabilities: string[]; // the ones this daemon accepted for this connection; [] when none
  pending_forms?: Array<{
    // present when "forms" was accepted: every form waiting in the contact's conversations
    form_id: string;
    conversation_id: string;
    conversation_title: string | null;
    title: string; // the form's title
    expires_at: string; // UTC ISO, on the daemon's clock
  }>;
}
```

- `capabilities`: what the client asked for, less anything this daemon doesn't know or has turned off. With `[forms] enabled = false` it's `[]`.
- `pending_forms`: forms that are open and waiting, oldest first, across all of the contact's conversations, so a client can show "Wren is waiting for a form in 'Blog setup'" and mark the conversation in its switcher. The full form comes with that conversation's [`history_page`](#history_page).

### Example

```json
{
  "type": "client_hello_ack",
  "capabilities": ["forms"],
  "pending_forms": [
    {
      "form_id": "8d2e4b1a-6c3f-4e2d-9a1b-0f7e6d5c4b3a",
      "conversation_id": "4f1c2a9e-1b2d-4c3e-9f8a-7d6e5c4b3a21",
      "conversation_title": "Blog setup",
      "title": "WordPress access for larkspur",
      "expires_at": "2026-11-27T10:30:00.000Z"
    }
  ]
}
```

---

## `conversation_finalized`

Reply to [`finalize`](./client-messages.md#finalize). Reports that a conversation has been closed, and what happened to its unconsolidated tail.

### Schema

```ts
{
  type: "conversation_finalized";
  conversation_id: string;
  conversation_title: string | null;
  memory: "fold" | "discard";
  turns_folded: number;
  turns_discarded: number;
}
```

- `conversation_id`: the conversation that was closed. Its status is now `finalized` and it no longer appears in [`conversations_list`](#conversations_list).
- `conversation_title`: the title at the time of closing, or `null`, so a client can name the thread in its confirmation.
- `memory`: the choice the daemon applied, echoing the request (`"fold"` when the request left it out).
- `turns_folded`: turns drained into short-term memory. Always `0` for `discard`.
- `turns_discarded`: turns kept out of memory. Always `0` for `fold`.

Both counts at zero means there was no tail to deal with, which is a successful no-op. A fold that failed never arrives here; it arrives as an [`error`](#error) and the conversation stays open.

### Example

```json
{
  "type": "conversation_finalized",
  "conversation_id": "01HXYZ...",
  "conversation_title": "Robin startup",
  "memory": "discard",
  "turns_folded": 0,
  "turns_discarded": 12
}
```

---

## `conversation_parked`

Reply to [`park`](./client-messages.md#park). Reports that a conversation's unconsolidated tail has been folded into short-term memory, with the conversation left open.

### Schema

```ts
{
  type: "conversation_parked";
  conversation_id: string;
  conversation_title: string | null;
  parked: boolean;
  turns_parked: number;
}
```

- `conversation_id`: the conversation that was parked. It is still `active` and still appears in [`conversations_list`](#conversations_list); parking does not close a thread.
- `conversation_title`: the title at the time of parking, or `null` for an untitled conversation. Provided so a client can name the thread in its confirmation without a second round trip.
- `parked`: whether any turns were actually folded in. `false` means there was nothing above the consolidation watermark, which is a **successful no-op**, not a failure.
- `turns_parked`: how many turns were folded in. Always `0` when `parked` is `false`.

A drain that was attempted and failed does **not** arrive here with `parked: false`. It arrives as an [`error`](#error), and the conversation's turns remain live and unconsolidated. Keep the two apart in your UI: telling an operator "nothing to do" when the fold actually failed is the one misreport worth designing against, because the reason they typed the command was to be told the content is safe.

### Example

```json
{
  "type": "conversation_parked",
  "conversation_id": "01HXYZ...",
  "conversation_title": "WordPress Weekly",
  "parked": true,
  "turns_parked": 7
}
```

A no-op park:

```json
{
  "type": "conversation_parked",
  "conversation_id": "01HXYZ...",
  "conversation_title": "WordPress Weekly",
  "parked": false,
  "turns_parked": 0
}
```

---

## `conversation_renamed`

Notification that a conversation's title changed. Emitted in two situations:

1. **Solicited:** in direct reply to a [`rename`](./client-messages.md#rename) message.
2. **Unsolicited:** after a [`chat`](./client-messages.md#chat) turn when the post-turn auto-titler decides the conversation has earned a title (or that a stale title needs refreshing).

The `source` field tells the two apart.

### Schema

```ts
{
  type: "conversation_renamed";
  conversation_id: string;
  title: string;
  source: "auto" | "manual";
}
```

- `source: "manual"`: the operator supplied a title via `rename`.
- `source: "auto"`: the auto-titler ran. Either because the operator asked for it (a `rename` with no `title`) or because the post-turn maintenance chain decided on its own. From the wire there's no way to distinguish those two sub-cases; clients usually don't need to.

Clients should treat this message as authoritative for the conversation's title and update any sidebar / window-title surface.

### Example

```json
{
  "type": "conversation_renamed",
  "conversation_id": "01HXYZ...",
  "title": "Q2 planning notes",
  "source": "manual"
}
```

---

## `conversations_list`

Reply to [`conversations`](./client-messages.md#conversations). The caller's conversations, newest-first by `updated_at`, scoped to the caller's contact. Added in **protocol v2**.

### Schema

```ts
{
  type: "conversations_list";
  conversations: Array<{
    id: string;
    title: string | null;
    updated_at: string; // ISO-8601
    model_alias: string;
    turn_count: number; // completed turns only
  }>;
  has_more: boolean; // older conversations exist before this page
}
```

- `conversations`: newest-first. A conversation that hasn't been auto-titled yet usually has a placeholder title (`new` stores a localised one, and a conversation a `chat` created takes the start of its first message); `title` can still be null for one created another way.
- `turn_count`: completed turns only (in-flight excluded); a rough size indicator for a switcher.
- Which conversations appear depends on two operator settings: program iteration threads only with `[chat] show_program_conversations`, and the agent's inner monologues (read-only) only with `[chat] show_monologue_conversations`. There's no field marking a monologue; its title starts "Inner monologue".
- `has_more`: true when older conversations exist. Page on by sending the last item's `updated_at` as the next request's `before_updated_at`.

### Example

```json
{
  "type": "conversations_list",
  "conversations": [
    {
      "id": "01HXZB...",
      "title": "Planning my holidays",
      "updated_at": "2026-06-21T14:05:02.873Z",
      "model_alias": "default",
      "turn_count": 9
    },
    {
      "id": "01HXYZ...",
      "title": "Q2 planning notes",
      "updated_at": "2026-06-20T18:30:00.000Z",
      "model_alias": "sonnet",
      "turn_count": 17
    }
  ],
  "has_more": false
}
```

---

## `dream_result`

Reply to [`dream`](./client-messages.md#dream). Describes what (if anything) the dream accomplished.

### Schema

```ts
{
  type: "dream_result";
  dreamed: boolean;
  files_processed: number;
  long_term_updated: boolean;
  core_updated: boolean;
  bio_updates: string[];
  headlines_regenerated: string[];
  duration_ms: number;
}
```

- `dreamed: false`: the dream was a no-op. Typically because another dream is already running (lock held) or because there was nothing in short-term memory to consolidate. Display this to the operator without alarm.
- `files_processed`: count of short-term files drained. Zero for a no-op.
- `long_term_updated` / `core_updated`: boolean flags indicating which memory tiers were actually written to.
- `bio_updates`: contact slugs whose bios were edited by the dream. Useful for letting the operator audit changes.
- `headlines_regenerated`: contact slugs whose cached `metadata.headline` was regenerated by the dream's post-bio sweep. Empty when no cache was stale.
- `duration_ms`: wall-clock time in milliseconds.

### Example

```json
{
  "type": "dream_result",
  "dreamed": true,
  "files_processed": 4,
  "long_term_updated": true,
  "core_updated": false,
  "bio_updates": ["zee", "coop"],
  "headlines_regenerated": ["zee"],
  "duration_ms": 8240
}
```

---

## `error`

Anything went wrong. Carries one human-readable English message.

### Schema

```ts
{
  type: "error";
  message: string;
  attachment_id?: string; // only when answering an `attachment_fetch`
  request_id?: string; // the request this answers: a `form_request`'s own `request_id`, or a `form_submit`'s `form_id`
}
```

There are no error codes. `message` is opaque to clients beyond display. Treat it as text intended for the operator.

Emitted on:

- Malformed JSON in a received line (`"Invalid JSON"`).
- Unknown message `type` (`"Unknown message type"`).
- A line that is valid JSON but the wrong shape: not an object, no string `type`, or a field of the wrong type (`"A message must be a JSON object"`, `"chat: message must be a string"`, and so on).
- Empty `chat.message` (`"Message is empty"`).
- A `conversation_id`, on any message, that is unknown or belongs to another contact (`"Conversation not found"`, deliberately the same for both so foreign IDs cannot be probed).
- A monologue `conversation_id` on any message other than `history`, `info` or `show_model` (`"The inner monologue is read-only. Nobody can send messages into it."`).
- Any message sent before `welcome` (`"Not authenticated"`).
- `rename` without `conversation_id` (`"No conversation selected"`).
- `set_model` with an unknown alias and no `/` (`"Unknown model or alias: …"`).
- `set_model` with an unknown provider in a direct target (`"Provider "…" is not configured."`).
- `set_model` when the principal has no active conversation (`"No active conversation to set model on."`).
- `capture` with an unrecognised action (`"Unknown capture action: …"`).
- `finalize` without `conversation_id` (`"finalize needs a conversation_id"`), with a `memory` other than `fold` or `discard`, or when the fold fails (`"Finalize failed: …"`).
- `history` with no `conversation_id` and nothing to default to (`"No conversation available"`).
- A failed `park` drain, `rename` (`"Rename failed: …"`) or `dream` (`"Dream failed: …"`).
- Database failures in `new`, `history` and `conversations` (`"Failed to create conversation"`, `"Failed to fetch history"`, `"Failed to list conversations"`).
- `chat` naming an image path the conversation's model can't accept, or a model whose provider isn't configured.
- A refused `attachment_fetch`, with `attachment_id` set (see [client-messages.md#attachment_fetch](./client-messages.md#attachment_fetch)).
- A refused `form_request` (see [client-messages.md#form_request](./client-messages.md#form_request)), with `request_id` set to the request's own `request_id` when it sent one; and a `form_submit` naming an unknown form, with `request_id` set to its `form_id`. A client must not treat an error with `request_id` as the end of a chat turn.
- Any thrown exception during `chat` dispatch: the message is the raw exception text from the provider, tool, or DB layer.
- A conversation with four messages already waiting behind a running turn (`"This conversation is busy with other messages. Try again in a moment."`).
- Too many messages running at once, on the connection or across the daemon (`"Too many requests are still running on this connection. Wait for some replies, then try again."`, `"The agent is handling too many requests right now. Try again shortly."`). See [overview.md](./overview.md).
- A line longer than the daemon accepts (`"That message is too large to send."`).
- A message that arrives while the daemon is stopping (`"The agent is shutting down."`), or an unexpected failure in a handler (`"Internal error handling that message"`; the detail is in the daemon's log).
- A refused `upload` (see [client-messages.md#upload](./client-messages.md#upload)).
- A failure building `welcome` after a successful auth (`"Failed to load session"`). No `welcome` follows, but the connection is authenticated and stays open.
- Production-only auth refusal (`"Connection rejected: …"`, or `"Authentication failed."` when the peer credentials can't be read), followed immediately by socket close.

The connection stays open after an `error` unless the daemon also explicitly closes it (only the auth-refusal cases do this).

### Example

```json
{ "type": "error", "message": "Provider \"openai\" is not configured." }
```

---

## `finalizing`

Side-channel notification sent when a [`new`](./client-messages.md#new), a [`park`](./client-messages.md#park) or a [`finalize`](./client-messages.md#finalize) with `memory: "fold"` starts folding a conversation that has unconsolidated tail-end turns. For `park` and `finalize` it comes before the reply. For `new` it comes after `new_conversation`, because `new` replies at once and folds in the background. The drain itself is a multi-second LLM call; clients should render this as _"folding conversation into memory…"_ so the operator knows what's happening rather than seeing a hang.

Keep that wording neutral about _which_ conversation. `new` drains the one being left behind; `park` drains the one being kept; `finalize` drains the one it names. The bundled CLI says "folding conversation into memory…" for both rather than naming a relationship that only holds for one of them.

If there is nothing to consolidate (empty, or already drained), the daemon doesn't send `finalizing`. The CLI client treats absence as "no wait expected."

### Schema

```ts
{
  type: "finalizing";
  conversation_id: string;
}
```

- `conversation_id`: the conversation being _drained_. After `new` that's the previous conversation, not the new one. After `park` it's the conversation the operator is keeping. After `finalize` it's the one being closed.

### Example

```json
{ "type": "finalizing", "conversation_id": "01HXYZ..." }
```

---

## `form`

A form to show the person, as a dialog. Sent to **every** connection of the conversation's contact that sent [`client_hello`](./client-messages.md#client_hello) with `forms`, so the TUI and the web UI behave the same with both open: when the agent opens one, after the [`response`](#response) of that turn; when a [`form_request`](./client-messages.md#form_request) opens one, at once. A form can therefore arrive for a conversation the client isn't showing: hold it per conversation and show it when the person goes there. Forms still waiting also come in `history_page`'s `pending_forms` and, as a summary, in [`client_hello_ack`](#client_hello_ack). See [forms.md](../forms.md) for the definition's full profile.

### Schema

```ts
{
  type: "form";
  form_id: string;
  conversation_id: string;
  expires_at: string; // UTC ISO; after this an answer gets `expired`
  definition: {
    title: string;
    purpose: string;
    submit_label?: string; // default "Submit"
    schema: {
      type: "object";
      properties: Record<string, Field>;
      required?: string[];
    };
    ui: UiElement; // always present: the daemon fills in a vertical layout when the form had none
  };
  asked_by: {
    agent_name: string;
    conversation_title: string | null;
    helper?: string; // a helper's own form
  };
  destinations: Record<string, string>; // every field: field name → the daemon's line saying where the answer goes
  request_id?: string; // on the requester's copy only: the `form_request`'s own `request_id`
}

type Field = {
  type: "string" | "integer" | "number" | "boolean";
  title: string;
  description?: string; // help text
  default?: string | number | boolean;
  // string
  minLength?: number; maxLength?: number; pattern?: string; // pattern: helper forms only, matches the whole value
  format?: "uri" | "email" | "phone" | "date" | "secret";
  enum?: string[]; oneOf?: { const: string; title: string }[];
  "x-sycamore-env"?: string; // informational
  // integer, number
  minimum?: number; maximum?: number; multipleOf?: number;
};

type UiElement =
  | { type: "VerticalLayout" | "HorizontalLayout"; elements: UiElement[] }
  | { type: "Group"; label: string; elements: UiElement[] }
  | { type: "Control"; scope: string; label?: string; options?: { multi?: boolean } } // scope "#/properties/<name>"
  | { type: "Categorization"; options?: { variant?: "tabs" | "stepper" }; elements: { type: "Category"; label: string; elements: UiElement[] }[] };
```

How to draw it:

- Show `asked_by` and the conversation in a fixed place the definition can't style, and each `destinations` line under its field. These are written by the daemon, never by the agent: they're how the person can tell which answers the agent reads ("Wren will see this answer.") and where a secret goes ("Saved as the secret larkspur_wp_user. Wren can't read it."). `asked_by.agent_name` is the agent's `display_name`, or its `name` when there's none.
- `expires_at` is on the daemon's clock, which may differ from the client's. A countdown is a hint; the daemon decides, and says so with `form_status`.
- `format: "secret"`: a masked input with a way to reveal it. Never prefill, log or keep the value.
- `enum` / `oneOf`: a choice list. `boolean`: a checkbox. `multi`: a text area. `date`: a date picker that produces `YYYY-MM-DD`.
- `Categorization`: tabs, or with `variant: "stepper"`, one step at a time with Next and Back, checking each step's fields before Next.
- Check values as the person types if you like; the daemon checks again and is the authority.
- A control's `label` overrides its field's `title`.

---

## `form_status`

The outcome of a [`form_submit`](./client-messages.md#form_submit), to the connection that sent it. When a form closes (submitted, cancelled or expired), every other forms connection of the contact gets the same news unprompted, so a form answered in one client closes in the others.

### Schema

```ts
{
  type: "form_status";
  form_id: string;
  conversation_id: string;
  status: "submitted" | "cancelled" | "expired" | "already_answered" | "invalid";
  errors?: Record<string, string>; // with "invalid": field name → what's wrong
  turn: boolean; // true when a chat turn has started on this connection and its `response` will follow
}
```

- Close the form on anything but `invalid`, and drop it wherever it's held. With `invalid` the form is still open: show each message by its field.
- `turn`: whether to show the thinking state. It's `true` only on the answering connection, after `submitted`, or after `cancelled` of a form the agent opened. Cancelling a form the person opened with `/setup` starts no turn.
- A form's secrets are saved all or none. If one can't be saved, the others from the same answer are put back as they were, and `invalid` names the field that failed (`couldn't be saved; see the daemon's log`) and the others (`not saved, because another secret in this form couldn't be`). In the rare case a secret can't be put back, its message says so.

---

## `history_page`

Reply to [`history`](./client-messages.md#history). A page of a conversation's messages for display, oldest-first within the page. Added in **protocol v2**.

### Schema

```ts
{
  type: "history_page";
  conversation_id: string;
  locale: string; // the conversation's effective BCP-47 locale (`locale` capability)
  locale_source: "conversation" | "global" | "host" | "fallback";
  messages: Array<{
    role: "user" | "assistant";
    content: ContentBlock[]; // same shape as `response.content`
    sequence: number; // the source turn's sequence
    turn_id: string;
    created_at: string; // ISO-8601
    model?: string; // assistant records only
    provider?: string; // assistant records only
    attachments?: Attachment[]; // assistant records only; see `response`
  }>;
  has_more: boolean; // older turns exist before this page
  oldest_sequence: number | null; // smallest sequence in the page — the next-older-page cursor
  pending_forms?: FormMessage[]; // forms waiting here; only for a client that sent client_hello with forms
}
```

- `messages`: chronological (oldest-first) within the page. One turn expands to up to two records: a `user` message (when the turn carried a human prompt) then the `assistant` reply. Turns not started by a person (program runs, events) contribute only an `assistant` record. A `user` record's `content` is the message text as one `text` block, followed by any images attached to it. It doesn't include the `<sent …/>` time tag the model sees.
- `content`: identical shape to a live [`response`](#response)'s `content` (a `ContentBlock[]`, including any `tool_use` blocks), so one renderer handles both. It is the _raw_ recorded content, not the compressed summaries used for model context.
- `sequence`, `turn_id`, `created_at`: from the source turn, so both records from one turn share them. `created_at` is when the turn started.
- `model` / `provider`: present on `assistant` records (what produced the reply); absent on `user` records.
- `attachments`: on `assistant` records whose turn attached files, the same as the live [`response`](#response) carried, with `expired` brought up to date. Absent otherwise, and absent everywhere when the `attachments` capability isn't listed.
- `pending_forms`: each one a [`form`](#form) message as it was sent. Show them when switching to the conversation or reconnecting. It comes on every page, older pages included, so dedupe by `form_id`. Absent for a client that didn't say it can show forms.
- `has_more` / `oldest_sequence`: paginate backwards by sending `oldest_sequence` as the next `history` request's `before_sequence`. `oldest_sequence` is null only for an empty page.
- `locale` / `locale_source`: the conversation's effective locale, as in [`info_response`](#info_response). A client switching conversations fetches the new one's history, so this is where it learns the new locale. Every page carries it. Sent when `welcome.agent.capabilities` includes `locale`.

### Example

```json
{
  "type": "history_page",
  "conversation_id": "01HXYZ...",
  "locale": "en-GB",
  "locale_source": "global",
  "messages": [
    {
      "role": "user",
      "content": [{ "type": "text", "text": "What's on my plate?" }],
      "sequence": 11,
      "turn_id": "01H...",
      "created_at": "2026-06-21T09:00:00.000Z"
    },
    {
      "role": "assistant",
      "content": [{ "type": "text", "text": "Three things today: …" }],
      "sequence": 11,
      "turn_id": "01H...",
      "created_at": "2026-06-21T09:00:00.000Z",
      "model": "claude-sonnet-4-6",
      "provider": "anthropic"
    }
  ],
  "has_more": true,
  "oldest_sequence": 11
}
```

---

## `info_response`

Reply to [`info`](./client-messages.md#info). Snapshot of one conversation's runtime state.

### Schema

```ts
{
  type: "info_response";
  conversation_id: string | null;
  conversation_title: string | null;
  model_alias: string | null;
  model_resolved: string | null;
  turn_count: number;
  estimated_tokens: number;
  consolidation_watermark: number;
  consolidation_threshold: number;
  locale: string;
  locale_source: "conversation" | "global" | "host" | "fallback";
}
```

- All `conversation_*` / `model_*` fields are null when the principal has no active conversation. The daemon still returns an `info_response`, with `turn_count`, `estimated_tokens` and `consolidation_watermark` at `0`, and the inherited default locale.
- `model_alias`: the alias string as stored on the conversation row (e.g. `"sonnet"`).
- `model_resolved`: the alias resolved to a `provider/model` target (e.g. `"anthropic/claude-3-5-sonnet-20241022"`). Falls back to the alias string itself if resolution fails (shouldn't happen on a healthy daemon, but the wire format admits it).
- `turn_count`: number of completed turns in the conversation. Excludes in-flight turns.
- `estimated_tokens`: running estimate (in tokens, per the project's token-estimator heuristic) of unconsolidated content. This is what gets compared against `consolidation_threshold` to decide when to consolidate.
- `consolidation_watermark`: the `sequence` of the last turn already consolidated, or `0`. Turns with `sequence ≤ watermark` are no longer carried verbatim in requests; they're represented by short-term memory summaries.
- `consolidation_threshold`: the operator-configured threshold (in tokens). When `estimated_tokens` crosses this, the post-turn maintenance chain triggers a consolidation. It always reports `threshold_tokens`; when the operator sets `threshold_pct` and the model's context size is known, the real trigger point is that percentage instead.
- `locale`: the BCP-47 locale used for this conversation's dispatches.
- `locale_source`: which rung of the resolution chain produced `locale`. `"conversation"` = explicit per-conversation override; `"global"` = operator's `[agent].locale`; `"host"` = derived from `LANG`; `"fallback"` = hard fallback (`en-GB`). Display this so the operator can tell an override from an inherited default.

### Example

```json
{
  "type": "info_response",
  "conversation_id": "01HXYZ...",
  "conversation_title": "Q2 planning notes",
  "model_alias": "sonnet",
  "model_resolved": "anthropic/claude-3-5-sonnet-20241022",
  "turn_count": 17,
  "estimated_tokens": 12480,
  "consolidation_watermark": 12,
  "consolidation_threshold": 32000,
  "locale": "en-GB",
  "locale_source": "global"
}
```

---

## `model_set`

Reply to [`set_model`](./client-messages.md#set_model). The alias was successfully written to the conversation row.

### Schema

```ts
{
  type: "model_set";
  model: string;
  resolved: string;
}
```

- `model`: verbatim copy of what the client sent (alias or direct target).
- `resolved`: the `provider/model` it resolves to. For a direct target, identical to `model`. For an alias, the alias dereferenced.

### Example

```json
{ "type": "model_set", "model": "sonnet", "resolved": "anthropic/claude-3-5-sonnet-20241022" }
```

---

## `model_show`

Reply to [`show_model`](./client-messages.md#show_model). Read-only. Reports the current alias without changing anything.

### Schema

```ts
{
  type: "model_show";
  conversation_id: string | null;
  alias: string | null;
  resolved: string | null;
}
```

All three fields are null when the principal has no active conversation. When present, `resolved` is the `provider/model` form.

### Example

```json
{
  "type": "model_show",
  "conversation_id": "01HXYZ...",
  "alias": "sonnet",
  "resolved": "anthropic/claude-3-5-sonnet-20241022"
}
```

---

## `models_list`

Reply to [`models`](./client-messages.md#models). Lists every alias configured on the daemon plus the current conversation's alias.

### Schema

```ts
{
  type: "models_list";
  aliases: Array<{ name: string; target: string }>;
  current: string | null;
}
```

- `aliases[*].name`: alias as the operator wrote it in `[aliases]`. Case-preserved.
- `aliases[*].target`: `provider/model` target the alias resolves to. Falls back to the raw alias string when resolution fails (shouldn't happen on a healthy daemon).
- `current`: alias on the principal's most-recent active conversation. Null when there is none.

### Example

```json
{
  "type": "models_list",
  "aliases": [
    { "name": "default", "target": "anthropic/claude-3-5-sonnet-20241022" },
    { "name": "haiku", "target": "anthropic/claude-3-5-haiku-20241022" },
    { "name": "opus", "target": "anthropic/claude-opus-4-20250514" }
  ],
  "current": "default"
}
```

---

## `new_conversation`

Acknowledgment of [`new`](./client-messages.md#new). Carries the id of the freshly-created conversation; clients should adopt this id for subsequent `chat` messages. The previous conversation isn't closed and stays in `conversations_list`.

### Schema

```ts
{
  type: "new_conversation";
  conversation_id: string;
  locale: string; // `locale` capability
  locale_source: "global" | "host" | "fallback";
}
```

- `locale` / `locale_source`: the new conversation's effective locale. A fresh conversation has no locale of its own, so this is always the inherited default, never `"conversation"`. Replace whatever locale the client was showing for the previous conversation.

### Example

```json
{
  "type": "new_conversation",
  "conversation_id": "01HXYZ...",
  "locale": "en-GB",
  "locale_source": "global"
}
```

---

## `pong`

Reply to [`ping`](./client-messages.md#ping). No payload beyond the type.

### Schema

```ts
{
  type: "pong";
}
```

### Example

```json
{ "type": "pong" }
```

---

## `progress`

A step in a running [`chat`](./client-messages.md#chat) turn. Sent only when the `chat` set `progress: true`, and always before that turn's `response`. A long turn is a loop of model calls and tool runs, and without `progress` a client sees nothing until the loop ends. With it, a client can show what the agent is doing as it happens.

This is not token streaming. Each message arrives when a model call or a tool finishes, so a single slow model call still shows nothing until it returns.

### Schema

```ts
{
  type: "progress";
  conversation_id: string;
  turn_id: string;
  round: number; // 1-based model call within the turn
} & (
  | { kind: "assistant_text"; text: string }
  | { kind: "tool_start"; tool_use_id: string; tool_name: string; input_summary: string }
  | { kind: "tool_end"; tool_use_id: string; tool_name: string; is_error: boolean; elapsed_ms: number }
)
```

- `conversation_id`, `turn_id`: match the `response` this turn will end with, so a client can route progress to the right thread.
- `round`: which model call in the turn produced this step. Each round is one model call followed by the tools it asked for.
- `kind: "assistant_text"`: text the model wrote alongside its tool calls, usually a line of narration ("I'll check the logs first"). Clipped to 2000 characters. Only sent for rounds that go on to run tools; the final answer arrives in the `response`, not here.
- `kind: "tool_start"`: a tool is about to run. `input_summary` is the tool's input as compact JSON, clipped to 200 characters: enough to tell one `shell_exec` from another, not the full input.
- `kind: "tool_end"`: that tool finished. `is_error` is `true` when the tool failed or wasn't available; the model sees the failure and carries on, so this is not a turn failure. `elapsed_ms` is the tool's own run time.

Tools in a round run one after another, so `tool_start` / `tool_end` pairs never interleave. Progress is informational only: the full content, including every tool call and result, still arrives in the `response`. A client that drops `progress` messages loses nothing but the live view.

### Example

```json
{ "type": "progress", "conversation_id": "01HXYZ...", "turn_id": "01HABC...", "round": 1, "kind": "assistant_text", "text": "I'll check the logs first." }
{ "type": "progress", "conversation_id": "01HXYZ...", "turn_id": "01HABC...", "round": 1, "kind": "tool_start", "tool_use_id": "toolu_01...", "tool_name": "shell_exec", "input_summary": "{\"command\":\"journalctl --user -u sycamore -n 50\"}" }
{ "type": "progress", "conversation_id": "01HXYZ...", "turn_id": "01HABC...", "round": 1, "kind": "tool_end", "tool_use_id": "toolu_01...", "tool_name": "shell_exec", "is_error": false, "elapsed_ms": 412 }
```

---

## `response`

Reply to [`chat`](./client-messages.md#chat). Emitted once when the tool loop terminates (provider returned `end_turn`, `max_tokens`, or another non-`tool_use` stop reason).

### Schema

```ts
{
  type: "response";
  conversation_id: string;
  turn_id: string;
  content: ContentBlock[];
  stop_reason: string | null;
  model: string;
  provider: string;
  usage: CanonicalUsage;
  elapsed_ms: number;
  attachments?: Attachment[]; // `attachments` capability; absent when none
}

interface Attachment {
  id: string; // opaque; send it in `attachment_fetch`
  filename: string;
  mime: string; // from Sycamore's own table, by extension
  size_bytes: number;
  sha256: string; // lowercase hex; cache on it
  expires_at: string; // UTC ISO-8601: when the daemon deletes its copy
  expired: boolean; // true once the copy is gone
}

type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ImageBlock;

interface TextBlock {
  type: "text";
  text: string;
}

interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string | ToolResultContentBlock[];
  is_error?: boolean;
}

interface ImageBlock {
  type: "image";
  media_type: string;       // e.g. "image/jpeg", "image/png", "image/webp", "image/gif"
  data: string;             // base64-encoded raw bytes
}

type ToolResultContentBlock = TextBlock | ImageBlock;

interface CanonicalUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;   // present only when the provider reported it
  cacheWriteTokens?: number;  // ditto
}
```

- `conversation_id`: the conversation this turn belongs to. May differ from what the client supplied if the client sent no `conversation_id` and the daemon auto-resumed or auto-created one.
- `turn_id`: the daemon's id for this turn. Useful for cross-referencing with capture files / database rows.
- `content`: **the model's content from every round of the tool loop, in order.** Not just the final assistant message. If the LLM called a tool, the array will contain `text` and `tool_use` blocks from the first round, then more `text` / `tool_use` from the next round, and so on, ending with the final answer. Tool results are not included: the daemon stores them but doesn't send them. Render in array order; the interleaving is meaningful.
- `stop_reason`: typically `"end_turn"`. May also be `"max_tokens"`, `"stop_sequence"`, or null. When the model's reply is cut off at its output limit, the daemon asks it, in one more call, to say what was cut off; `content` ends with that explanation, and `stop_reason` and `model` come from that call, so they're usually `"end_turn"`. `stop_reason` stays `"max_tokens"` only if that extra call fails. `"tool_use"` normally never appears here because the daemon loops on `tool_use` and only returns when the loop terminates. The exception is a turn that hits the tool-round cap (`[chat].max_tool_rounds`): the last model call's stop reason is passed through as it is, with any unexecuted `tool_use` blocks stripped.
- `model`: the actual model string the provider reported for the turn's last model call. May differ from the conversation's alias-resolved target (e.g. provider routing decisions, OpenRouter fallbacks).
- `provider`: provider name (`"anthropic"`, `"openrouter"`, `"local"`, …).
- `usage`: token counts, summed across every model call in the turn. **`camelCase` field names**, see the wire-format wart in [overview.md](./overview.md#wire-format-wart-naming-convention). `cacheReadTokens` and `cacheWriteTokens` are present when the provider supports prompt caching and reported numbers; absent otherwise.
- `attachments`: files the agent attached during the turn with its `chat_attach` tool, in the order it attached them. The bytes aren't here; fetch them with [`attachment_fetch`](./client-messages.md#attachment_fetch). The daemon keeps each file for a few days (`[attachments] retention_days`, 7 by default). After `expires_at` the file is still listed, with `expired: true`, but can't be fetched. Absent when the turn attached nothing, and always absent when the `attachments` capability isn't listed.
- `elapsed_ms`: wall-clock time the daemon spent on this turn, in milliseconds. Includes provider round-trip, tool execution, DB writes, but not the post-turn maintenance chain (which runs in the background after the response is sent).

### Rendering content blocks

A typical text-only turn:

```json
{
  "type": "response",
  "conversation_id": "01HXYZ...",
  "turn_id": "01HXYZ...",
  "content": [{ "type": "text", "text": "Sure — here's the summary you asked for." }],
  "stop_reason": "end_turn",
  "model": "claude-3-5-sonnet-20241022",
  "provider": "anthropic",
  "usage": { "inputTokens": 1240, "outputTokens": 85, "cacheReadTokens": 920 },
  "elapsed_ms": 2340
}
```

A turn that used a tool (note the interleaving):

```json
{
  "type": "response",
  "conversation_id": "01HXYZ...",
  "turn_id": "01HXYZ...",
  "content": [
    { "type": "text", "text": "Let me check that for you." },
    {
      "type": "tool_use",
      "id": "toolu_01",
      "name": "web_fetch",
      "input": { "url": "https://example.com" }
    },
    { "type": "text", "text": "That page says the office is closed today." }
  ],
  "stop_reason": "end_turn",
  "model": "claude-3-5-sonnet-20241022",
  "provider": "anthropic",
  "usage": { "inputTokens": 1820, "outputTokens": 42 },
  "elapsed_ms": 4120
}
```

The `ToolResultBlock` type is listed because it's part of `ContentBlock`, but today neither `response` nor `history_page` carries one. To see whether a tool failed while a turn runs, set `progress: true` on the `chat` and watch `tool_end.is_error`.

### Rendering recommendations

For a TUI / GUI client:

- **`text` blocks:** display verbatim. Newlines are significant.
- **`tool_use` blocks:** show as a compact `[tool: <name>]` line or a foldable section showing the `input`. Don't render the input by default. It can be large.
- **`image` blocks at the top level:** rare in `response.content` today, but the wire format admits them. GUI clients display inline; TUI clients summarise.
- **`usage`:** show somewhere: a status line is fine. Operators care about token accounting.
- **`elapsed_ms`:** format as `2.3s` rather than the raw number for the operator.
- **`attachments`:** show each under the reply with its name, type and size, and download it when clicked. A GUI can fetch image types straight away and show them inline. A TUI can show just the details. Grey out an expired one. Use `mime` as given and never sniff the content.

---

## `upload_saved`

Reply to [`upload`](./client-messages.md#upload): the file passed its checks and scan and is saved. Sent before any turn starts, so a client can show the file as delivered while the agent is still thinking.

### Schema

```ts
{
  type: "upload_saved";
  conversation_id: string;
  upload_id: string;
  filename: string; // the name it was saved under
  saved_path: string; // absolute path on the agent's host
  size_bytes: number;
}
```

- `filename`: may differ from the name sent, after cleaning or numbering (`Book1 (2).xlsx`).
- `saved_path`: where the file landed. The agent usually renames and moves it soon after, so treat this as a receipt, not a lasting address.

### Example

```json
{
  "type": "upload_saved",
  "conversation_id": "01HXYZ...",
  "upload_id": "6f1c…",
  "filename": "Book1 (3).xlsx",
  "saved_path": "/home/robin/Downloads/Book1 (3).xlsx",
  "size_bytes": 48213
}
```

---

## `welcome`

The first message the daemon sends after a successful auth. Carries the connection's resolved identity and the principal's most recently updated open socket conversation (if any).

A client receives **exactly one `welcome`** per connection. If you don't see one within a reasonable timeout (a few seconds), assume the connection is broken and close it.

### Schema

```ts
{
  type: "welcome";
  protocol_version: number; // wire-protocol version — see "Versioning" below
  principal: string; // display name from the principals table; "Unknown" if missing
  principal_id: string; // the resolved principal id (a UUID)
  conversation_id: string | null; // most recently updated open socket conversation, or null
  conversation_title: string | null;
  locale: string; // effective BCP-47 locale (`locale` capability)
  locale_source: "conversation" | "global" | "host" | "fallback";
  agent?: {
    // protocol 3 onwards; see "The agent object" below
    name: string; // the agent's POSIX user, e.g. "zee"
    display_name?: string; // e.g. "Zee"
    tagline?: string; // one line, e.g. "Headwall operations and accounts"
    accent_color?: string; // "#RRGGBB"
    avatar?: {
      sha256: string; // lowercase hex digest of the image bytes
      mime: "image/png" | "image/jpeg" | "image/webp";
      width: number; // pixels
      height: number; // pixels
      bytes: number; // size of the image file
    };
    sycamore_version?: string; // e.g. "0.51.0"
    capabilities: string[];
    uploads?: {
      // only with the `upload` capability
      max_bytes: number; // the largest file accepted
      extensions: string[]; // lower case, no dot: ["xlsx", "csv", "pdf", …]
    };
    attachments?: {
      // only with the `attachments` capability
      max_bytes: number; // the largest file the agent can attach
    };
    forms?: {
      // only with the `forms` capability
      expiry_minutes: number; // how long a form waits for an answer
    };
  };
}
```

- `protocol_version`: the daemon's chat-socket protocol version. `1` was the original; `2` added `history` / `conversations`; `3` added the `agent` object and the `avatar` / `avatar_image` pair. From protocol 3, check `agent.capabilities` for optional features rather than comparing version numbers (see [overview.md §"Versioning and capabilities"](./overview.md#versioning-and-capabilities)). Against a protocol-2 daemon, which has no `agent`, treat `conversations` and `history` as available. A maximally-defensive client should treat a missing `protocol_version` as `1`.
- `principal`: human display name. Use for status bars / window titles. May be `"Unknown"` if the resolved principal row is missing a `display_name` (rare but legal).
- `principal_id`: opaque id. Carry it through, log it if you want, but it has no public meaning beyond _"this is who the daemon thinks you are."_
- `conversation_id` / `conversation_title`: the conversation a fresh `chat` would auto-resume into. Use this to render an initial banner (_"Resumed: Q2 planning notes"_ or _"No active conversation. Your first message will start one."_).
- `locale` / `locale_source`: the effective locale of the conversation in `conversation_id`, as in [`info_response`](#info_response). When `conversation_id` is null it's the inherited default, which is also what a conversation started by the first `chat` will use. Sent when `agent.capabilities` includes `locale`.

### The agent object

How the agent presents itself. It's the same for every principal, and it's presentation only: it never carries the system prompt, host names, paths, contact details or model configuration. The operator sets it in the `[profile]` section of `sycamore.toml`; the agent itself can't change it. It's read at startup, so a change takes a daemon restart and open connections aren't told.

- `name`: always present. The POSIX user the daemon runs as, the same name as the socket file under `/var/sycamore/`. Use it as the agent's identifier.
- `display_name`, `tagline`, `accent_color`: each left out entirely when the operator hasn't set it, never sent as `null` or `""`. `display_name` is at most 64 characters and `tagline` at most 120, both plain text on a single line. `accent_color` is always exactly `#` plus six hex digits, so it can go straight into a style.
- `avatar`: describes the image without carrying it. Fetch the bytes with [`avatar`](./client-messages.md#avatar). A client that caches the image can compare `sha256` with its cached copy and skip the fetch. Left out when no avatar is configured.
- `sycamore_version`: the daemon's release version, for display and diagnostics. Don't gate features on it.
- `capabilities`: optional features this daemon supports, by name. Currently `conversations`, `history`, `park`, `finalize`, `progress`, `locale`, `avatar` (listed only when an avatar is configured), `upload` (listed only when uploads are on), `attachments` (listed only when attachments are on) and `forms` (listed only when forms are on). Ignore names you don't recognise.
- `uploads`: the upload limits, present exactly when `capabilities` includes `upload`. Use them for the file picker's accepted types and a size check before sending. Show the upload control only when this is present.
- `attachments`: present exactly when `capabilities` includes `attachments`. `max_bytes` is the largest file the agent can attach, so the longest `attachment_data` is that in base64 plus the JSON around it.
- `forms`: present exactly when `capabilities` includes `forms`. A client that can show forms sends [`client_hello`](./client-messages.md#client_hello) when it sees the capability.

A suggested fallback when there's no avatar, or before it has been fetched: the first letter of `display_name` (or `name`) in a circle of `accent_color`, or a neutral colour.

### Example

```json
{
  "type": "welcome",
  "protocol_version": 3,
  "principal": "Coop",
  "principal_id": "01HXYZ...",
  "conversation_id": "01HXYZ...",
  "conversation_title": "Q2 planning notes",
  "locale": "en-GB",
  "locale_source": "global",
  "agent": {
    "name": "zee",
    "display_name": "Zee",
    "tagline": "Headwall operations and accounts",
    "accent_color": "#2E7D32",
    "avatar": {
      "sha256": "9f2c…",
      "mime": "image/png",
      "width": 256,
      "height": 256,
      "bytes": 18234
    },
    "sycamore_version": "0.51.0",
    "capabilities": ["conversations", "history", "park", "finalize", "progress", "locale", "avatar"]
  }
}
```

When the connection is going to be rejected (production mode, peer auth failed), the daemon emits `error` _instead of_ `welcome` and closes the socket. A client that receives `error` as the first message should display it and offer reconnect / give up; it should not send any further messages on that socket.
