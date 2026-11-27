# Sycamore chat-socket protocol: client messages

Every message a client can send to the daemon, in alphabetical order by `type`. Each entry pins the JSON schema, gives an example, and lists every server message the daemon may emit in reply.

For framing / transport / authentication see [overview.md](./overview.md). For the server messages referenced here see [server-messages.md](./server-messages.md).

A reminder on naming: top-level field names are `snake_case` throughout this protocol. The only exception is `usage` (inside a server `response`), which uses `camelCase`, see [overview.md §"Wire-format wart"](./overview.md#wire-format-wart-naming-convention).

## Conversation access

Every message that carries a `conversation_id` is checked before its handler runs. The conversation must belong to the connection's contact; anything else gets `error: "Conversation not found"`.

The one exception is the agent's inner monologue. When the operator sets `[chat] show_monologue_conversations = true`, monologues appear in [`conversations`](#conversations) and can be read with [`history`](#history), [`info`](#info) and [`show_model`](#show_model). Any other message naming a monologue (`chat`, `new`, `park`, `finalize`, `rename`, `set_model`, `upload`, `attachment_fetch`, …) gets `error: "The inner monologue is read-only. Nobody can send messages into it."`, with `attachment_id` set when it answers an `attachment_fetch`. With the setting off, a monologue id is treated like any other foreign id: `"Conversation not found"`.

---

## `attachment_fetch`

Fetch the bytes of a file the agent attached to a reply. Send it only when `welcome.agent.capabilities` includes `attachments`. The files a turn attached are listed in its [`response`](./server-messages.md#response) and its [`history_page`](./server-messages.md#history_page) record, under `attachments`.

### Schema

```ts
{
  type: "attachment_fetch";
  conversation_id: string; // required: the conversation the attachment belongs to
  attachment_id: string; // `id` from an `attachments` entry
}
```

- `conversation_id`: required, and the caller must be able to see it, by the same rule as `history`.
- `attachment_id`: opaque. Never a path.

### Example

```json
{ "type": "attachment_fetch", "conversation_id": "01HXYZ...", "attachment_id": "att_5d0c…" }
```

### Reply

One [`attachment_data`](./server-messages.md#attachment_data) with the file in base64.

On refusal: one [`error`](./server-messages.md#error) whose `attachment_id` is the one you asked for, so a client fetching several files at once can tell which failed. The `message` can be shown to the person as it is:

- `"That attachment wasn't found."` (unknown id, or one from another conversation)
- `"robot.png has expired and is no longer available."` (past `expires_at`)
- `"robot.png has changed since it was attached, so it wasn't sent."`
- `"Conversation not found"` (a conversation the caller can't see)
- `"This agent doesn't send attachments."` (attachments are off)
- `"robot.png is no longer available."` (the stored copy went missing before its expiry)
- `"An attachment_fetch needs conversation_id and attachment_id."`
- `"Something went wrong reading that attachment."` (an unexpected failure on the daemon; it's logged)
- `"The inner monologue is read-only. Nobody can send messages into it."` (a monologue `conversation_id`)

The file can be several megabytes, so `attachment_data` can be a long line: up to `welcome.agent.attachments.max_bytes` in base64, plus the JSON around it.

---

## `avatar`

Fetch the agent's avatar image. Added in protocol 3; offer it only when `welcome.agent.capabilities` includes `avatar`.

The image can be up to 256 KB, so it has its own request rather than riding in `welcome`. A client that caches the avatar should send this only when `welcome.agent.avatar.sha256` differs from its cached copy.

### Schema

```ts
{
  type: "avatar";
}
```

### Example

```json
{ "type": "avatar" }
```

### Reply

One [`avatar_image`](./server-messages.md#avatar_image), with `avatar: null` when no avatar is configured. Only one `avatar` request is expected in flight; match the reply by `type`.

---

## `capture`

Toggle per-connection request/response capture. When `on`, the daemon writes a `<timestamp>-request.json` and `<timestamp>-response.json` pair to the captures directory for every `chat` turn handled on this connection; provider errors yield `<timestamp>-request.json` + `<timestamp>-error.json`. Captures are diagnostic. The operator pulls them off disk when something needs investigating.

Capture state is **per connection**, not per principal. Closing the socket loses the toggle; new connections start with capture off.

### Schema

```ts
{
  type: "capture";
  action: "on" | "off" | "flush" | "status";
}
```

### Actions

- `on`: enable capture for this connection (creates the directory if missing).
- `off`: disable capture for this connection. Existing files stay on disk.
- `flush`: delete every `*.json` file in the captures directory. The connection's enabled/disabled state is unchanged.
- `status`: return the current `capture_status` without changing anything.

Any other `action` value yields an `error` message; the connection stays open.

### Example

```json
{ "type": "capture", "action": "on" }
```

### Reply

Every action returns one [`capture_status`](./server-messages.md#capture_status). Unknown actions return one [`error`](./server-messages.md#error).

---

## `chat`

Send a user turn into a conversation. The daemon dispatches Flow A (build canonical request → call provider → run tool loop until end-turn → store turn → run post-turn maintenance) and emits one `response` when the loop terminates.

This is the only message that can take a long time (multi-second LLM call, possibly 30+ seconds across a tool loop). All other messages reply within milliseconds.

### Schema

```ts
{
  type: "chat";
  message: string;
  conversation_id?: string;
  progress?: boolean;
}
```

- `message`: the user's text. Empty or whitespace-only messages get an `error` and are not stored as a turn.
- `conversation_id`: optional. When omitted, the daemon auto-resumes the principal's most recently updated open socket conversation (one started over the socket, not a program or event thread), or creates a fresh one if there is none. A conversation created this way takes the first 60 characters of the message as its title until the auto-titler replaces it. When provided, it must be one of the caller's own conversations. An unknown id, or one belonging to another contact, yields `error: "Conversation not found"`.
- `progress`: optional, default `false`. When `true`, the daemon sends [`progress`](./server-messages.md#progress) messages while the turn runs: the model's narration between tool calls, and the start and end of each tool. A daemon that predates `progress` ignores the field, so a client can always send it and treat progress as a bonus.

The daemon does not interpret slash commands inside `message`. If a client wants `/info`-style verbs, it parses them client-side and dispatches the corresponding typed message (e.g. `{type: "info"}`).

### Example

```json
{ "type": "chat", "message": "What's on my plate this morning?", "conversation_id": "01HXYZ..." }
```

### Reply

On success: one [`response`](./server-messages.md#response).

Side-channel messages that may arrive around the `response`:

- Zero or more [`progress`](./server-messages.md#progress) messages before the `response`, only when the `chat` set `progress: true`.
- One [`conversation_renamed`](./server-messages.md#conversation_renamed) with `source: "auto"` after the `response`, if this turn triggered the auto-titler. The titler runs in the background once the reply has been sent.

A conversation runs one turn at a time. A `chat` for a conversation that's already running a turn (from another client, or a queued event) waits for it to finish, so its `response` can take longer than the turn itself. Up to four messages can wait; past that the `chat` gets an `error`, "This conversation is busy with other messages. Try again in a moment."

On failure: one [`error`](./server-messages.md#error). Failure modes include empty message, a busy conversation, unknown `conversation_id`, a monologue `conversation_id` (read-only), provider unconfigured, an image path in the message that the model can't accept, and any thrown exception from dispatch (model error, tool crash, DB failure). The error message is the raw exception text. Display verbatim.

---

## `client_hello`

Tell the daemon what this client can show. Send it once, straight after `welcome`, when `welcome.agent.capabilities` includes `forms`, and on every reconnect. The daemon answers with [`client_hello_ack`](./server-messages.md#client_hello_ack).

### Schema

```ts
{
  type: "client_hello";
  capabilities: string[]; // today: "forms"
}
```

- `"forms"`: this client draws [`form`](./server-messages.md#form) messages and answers them with [`form_submit`](#form_submit). Only a connection that sent it gets forms: the agent is offered `form_open` only in its turns, and only it can send `form_request`.

Names the daemon doesn't know are ignored, and left out of the ack. A daemon before forms answers `error: "Unknown message type"`; treat that as "no client capabilities". Sending it again replaces the list.

The daemon handles a connection's messages concurrently, so a message sent straight after `client_hello` may be handled before the hello is applied. Wait for the `client_hello_ack` before sending anything that depends on it: a `chat` whose turn should be able to open a form, or a `form_request`.

### Reply

One [`client_hello_ack`](./server-messages.md#client_hello_ack): the capabilities accepted, and with `forms`, a summary of every form waiting in the contact's conversations.

### Example

```json
{ "type": "client_hello", "capabilities": ["forms"] }
```

---

## `conversations`

List the connecting contact's conversations, newest-first, for a client's switcher / sidebar. Read-only. Added in **protocol v2**.

Scoped to the caller's **contact** (the self-contact resolved from the connection's principal): a client only ever sees its own conversations, never another contact's, even one owned by the same principal. It spans every surface that created a conversation, including conversations started over WhatsApp before it was removed, so a TUI can list (and later resume) any of them.

Only open (`active`) conversations are listed. Program iteration threads are left out unless the operator sets `[chat] show_program_conversations = true`. Inner monologues are added, in any status, when `[chat] show_monologue_conversations = true`; they are read-only (see [Conversation access](#conversation-access)).

### Schema

```ts
{
  type: "conversations";
  limit?: number;             // page size; clamped to the server max (200), default 50
  before_updated_at?: string; // cursor: only conversations updated before this ISO-8601 timestamp
}
```

### Example

```json
{ "type": "conversations", "limit": 50 }
```

Fetch the next (older) page by passing the `updated_at` of the last conversation you received as `before_updated_at`.

### Reply

One [`conversations_list`](./server-messages.md#conversations_list). When the caller has no resolvable contact, the reply is an empty list (`conversations: [], has_more: false`) rather than an `error`.

---

## `dream`

Run a memory-consolidation pass synchronously. Drains short-term memory entries into long-term and core memory, then sweeps contact bios. Holds the daemon's dream lockfile until done, typically a few seconds, occasionally tens of seconds on a large backlog.

Operator-only: the connecting login must be in the daemon's `[chat] operators`. Anyone else gets an [`error`](./server-messages.md#error) starting "Dreaming is operator-only".

Multiple connections cannot run `dream` concurrently. The lockfile makes the second attempt return straight away with `dreamed: false`; it doesn't wait. A timer-driven background dream and a manual `dream` from chat are also mutually exclusive via the same lockfile.

### Schema

```ts
{
  type: "dream";
}
```

No arguments. The dream operates on the agent's whole memory tree, not a specific conversation.

### Example

```json
{ "type": "dream" }
```

### Reply

One [`dream_result`](./server-messages.md#dream_result), success or no-op. The `dreamed: false` case indicates "lock held by another process" or "nothing to do". Both are normal and the operator should be told the dream was a no-op.

---

## `finalize`

Close a named conversation, and choose what happens to its unconsolidated tail. With `memory: "fold"` (the default) the tail is drained into short-term memory, the same as [`new`](#new) does. With `memory: "discard"` it is kept out of memory for good. Either way the conversation's status becomes `finalized`, so it drops out of [`conversations`](#conversations) listings.

This is the message behind a "Delete" button in a conversation list. Unlike `new`, it names the conversation it closes and doesn't start a fresh one.

Use `discard` when a conversation went wrong and you don't want the agent to learn from it: it got someone's name wrong, or was working from a mistaken fact. Discarding moves the consolidation watermark past the tail without writing anything to memory, so no later finalise can fold those turns in either. The turns stay in the database and [`history`](#history) still returns them. Only the path into memory is cut.

Discard only covers the **unconsolidated tail**: the turns after the watermark. Turns before it are already in short-term memory, and may already have been dreamed into long-term memory. A client offering the choice should say so. [`info`](#info) gives it the numbers: `consolidation_watermark` is the sequence of the last turn already in memory, and the turns after it are the tail.

### Schema

```ts
{
  type: "finalize";
  conversation_id: string;
  memory?: "fold" | "discard";
}
```

`conversation_id` is required. There is no fallback to "the current conversation", because closing the wrong thread is not something to guess at. Without it the reply is `error: "finalize needs a conversation_id"`. `memory` defaults to `"fold"`; any other value is refused with an `error` and the conversation is left alone.

### Example

```json
{
  "type": "finalize",
  "conversation_id": "e0dbb7bd-2c4f-4a1e-9d3b-7c1f5a0e8b62",
  "memory": "discard"
}
```

### Reply

With `fold`, up to one [`finalizing`](./server-messages.md#finalizing) immediately (only when there is a tail to drain), followed by one [`conversation_finalized`](./server-messages.md#conversation_finalized). With `discard` there is no LLM call and no `finalizing`, just the `conversation_finalized`.

If a fold is attempted and fails, the reply is one [`error`](./server-messages.md#error) and the conversation is **left open**, with its turns still live and unconsolidated, so the operator can retry. Closing it anyway would leave turns that are in neither the context window nor memory.

Finalising an already-finalised conversation is not an error. Any tail it still has is dealt with as `memory` says, and a second `finalize` is a no-op with both counts at zero.

The usual ownership check applies: a conversation belonging to anyone else yields `error: "Conversation not found"`. The inner monologue can't be finalised from a client; it is closed by the dream.

---

## `form_request`

Open one of a helper's setup forms for the person, with no model involved: what a client sends for `/setup <helper> [<form>] [name=value …]`. Only after a [`client_hello`](#client_hello) with `forms`. See [forms.md](../forms.md).

### Schema

```ts
{
  type: "form_request";
  conversation_id: string; // required: where the form, and its result turn, belong
  helper: string; // the helper's slug
  form?: string; // which of its forms; omit when it has only one
  params?: Record<string, string>; // the form's params, e.g. { site: "larkspur" }
  request_id?: string; // chosen by the client, up to 128 characters; echoed on the reply
}
```

### Example

```json
{
  "type": "form_request",
  "conversation_id": "4f1c2a9e-…",
  "helper": "wordpress-content",
  "params": { "site": "larkspur" },
  "request_id": "setup-7"
}
```

### Reply

One [`form`](./server-messages.md#form), to show at once, carrying the same `request_id`. (The form also goes to the contact's other forms connections, without it.) On refusal, one [`error`](./server-messages.md#error), with the same `request_id`, whose `message` can be shown as it is: an unknown helper or form, a helper with several forms and none named (the message lists them), a missing or invalid param, a form that isn't valid, a form already waiting in the conversation, secret fields with no secret store, or `"This client hasn't said it can show forms (client_hello)."`. With forms off: `"This agent doesn't take forms."`

---

## `form_submit`

The person's answer to a [`form`](./server-messages.md#form): OK with the values, or Cancel.

### Schema

```ts
{
  type: "form_submit";
  conversation_id: string; // the form's conversation
  form_id: string;
  result: "ok" | "cancelled";
  values?: Record<string, string | number | boolean>; // with "ok": field name → value
}
```

- `values`: every field by its property name. Text is trimmed; empty text counts as no answer. Numbers as JSON numbers, checkboxes as booleans, a date as `"YYYY-MM-DD"`. Leave out a field the person didn't fill in.
- Secret fields are sent like any other text. The daemon saves them in the secret store and never stores or logs the value anywhere else. A client must not log or cache them either, and should drop them from memory once the reply comes.

### Example

```json
{
  "type": "form_submit",
  "conversation_id": "4f1c2a9e-…",
  "form_id": "8d2e…",
  "result": "ok",
  "values": { "larkspur_wp_user": "sam", "larkspur_wp_app_password": "abcd efgh ijkl mnop" }
}
```

### Reply

One [`form_status`](./server-messages.md#form_status):

- `submitted` or `cancelled`: done; close the form. When `turn` is `true`, a new turn has started in the conversation, so a [`response`](./server-messages.md#response) follows, as if the person had said `Submitted the form "…".` (or `Cancelled …`). Cancelling a form the person opened with `/setup` starts no turn (`turn: false`): the agent didn't ask, so there's nothing to tell it.
- `invalid`: `errors` says what's wrong with each field. The form stays open; show the messages by the fields and let the person try again. This includes a secret that couldn't be saved; a form's secrets are saved all or none.
- `already_answered`: another client answered first. Close the form.
- `expired`: too late. Close the form.

An unknown `form_id`, or one from another conversation, gets `error: "Form not found"` with `request_id` set to the `form_id`. With forms off: `"This agent doesn't take forms."`, with `request_id`.

---

## `history`

Fetch a page of a conversation's historic messages, for seeding a client UI and scrolling back. Read-only. Added in **protocol v2**.

Returns a **display projection** of the conversation's turns: a flat, chronological list of `user` / `assistant` records whose `content` is a `ContentBlock[]` in the same shape as a live [`response`](./server-messages.md#response), so a client renders history through the same code path it uses for live replies. Only completed turns appear (in-flight turns are skipped). Content is the _raw_ recorded text (what was actually said), not the compressed summaries the daemon uses internally for model context.

Access is scoped to the caller's **contact**: requesting a `conversation_id` that belongs to a different contact yields `error: "Conversation not found"` (it does not leak existence), even if the same principal owns it. A visible inner monologue is the exception; see [Conversation access](#conversation-access).

### Schema

```ts
{
  type: "history";
  conversation_id?: string; // omit → the most recently updated open socket conversation
  before_sequence?: number; // cursor: only turns with sequence < this. Omit → the newest page
  limit?: number;           // page size in turns; clamped to the server max (200), default 50
}
```

### Pagination

Pages are returned **oldest-first within the page**, so a client prepends an older page above what it already holds. To page backwards, take `oldest_sequence` from the reply and send it as the next request's `before_sequence`; `has_more` is true when older turns exist before the page. Note that one turn expands to up to two records (a `user` message and the `assistant` reply), so a page of _N_ turns yields up to _2N_ messages.

### Example

```json
{ "type": "history", "conversation_id": "01HXYZ...", "limit": 50 }
```

Then, to load the previous (older) page:

```json
{ "type": "history", "conversation_id": "01HXYZ...", "limit": 50, "before_sequence": 1234 }
```

### Reply

One [`history_page`](./server-messages.md#history_page). On a `conversation_id` that doesn't belong to the caller's contact, one [`error`](./server-messages.md#error) (`"Conversation not found"`). With no `conversation_id` and no conversation to default to, the error is `"No conversation available"`.

---

## `info`

Snapshot of one conversation's runtime state: turn count, estimated tokens, the consolidation watermark, the resolved model alias + target, the effective locale. Used by clients to render a status line / sidebar.

### Schema

```ts
{
  type: "info";
  conversation_id?: string;
}
```

- `conversation_id`: optional. When omitted, the daemon picks the principal's most recently updated open conversation from any surface (never the monologue). When there is none, the daemon still returns an `info_response`: the conversation and model fields are null, the counts are `0`, and `locale` is the inherited default.

### Example

```json
{ "type": "info" }
```

### Reply

One [`info_response`](./server-messages.md#info_response). No error path beyond DB failure.

---

## `models`

List configured model aliases plus the current conversation's alias. Used to populate model-pickers and tab-completion.

### Schema

```ts
{
  type: "models";
}
```

### Example

```json
{ "type": "models" }
```

### Reply

One [`models_list`](./server-messages.md#models_list). The `current` field is the most-recently-active conversation's alias, or null if the principal has none.

---

## `new`

Start a fresh conversation. The daemon creates it and replies at once with [`new_conversation`](./server-messages.md#new_conversation): there's no wait.

Then, in the background, it folds the conversation being left into short-term memory, so the new conversation's memory soon includes what was said there. The fold waits for any turn still running in that conversation, as [`park`](#park) does. If there's anything to fold, the daemon sends one [`finalizing`](./server-messages.md#finalizing) first, which can arrive while that earlier turn is still finishing. It always comes after `new_conversation`; a client can show it quietly or ignore it.

`conversation_id` names the conversation being left: send the one the client is showing. Without it, the daemon folds the principal's most recently updated open socket conversation, never one from another surface. A client with a switcher should always send it.

`new` doesn't close the conversation being left. Its status stays `active`, so it still appears in [`conversations`](#conversations) and can be resumed by id. Use [`finalize`](#finalize) to close one.

### Schema

```ts
{
  type: "new";
  conversation_id?: string; // the conversation being left; added in 1.0.4
}
```

Daemons before 1.0.4 don't use `conversation_id` to choose what to fold, but they still check it belongs to the caller, as for every message, so send one the client owns. They also fold before replying, so `finalizing` comes _before_ `new_conversation` and the reply can take several seconds. A client that works with any version should accept the two in either order.

### Example

```json
{ "type": "new", "conversation_id": "4f1c2a9e-1b2d-4c3e-9f8a-7d6e5c4b3a21" }
```

### Reply

One [`new_conversation`](./server-messages.md#new_conversation) as soon as the conversation exists, then up to one [`finalizing`](./server-messages.md#finalizing) if the conversation being left had a tail to fold. A failed fold is logged on the daemon and not reported; the conversation keeps its tail live, and the nightly dream folds it later. A client that needs to know the fold landed should send [`park`](#park) first.

If `conversation_id` names a conversation the caller doesn't own, the reply is one [`error`](./server-messages.md#error) (`"Conversation not found"`). If creating the new conversation fails, the reply is one `error` (`"Failed to create conversation"`). The connection stays open.

---

## `park`

Fold a conversation's unconsolidated tail into short-term memory and **leave the conversation open**, while the client waits: the reply comes once the fold is done. The conversation keeps `status: "active"`, so it still appears in [`conversations`](#conversations) listings and a later `chat` resumes it normally.

This exists for the end of a working session on a thread you are not finished with. `new` also folds the conversation being left, but in the background; `park` is for when you want to know the fold has landed before you go on. Without either, consolidation only runs from the post-turn hook (threshold-gated, so it needs a further turn in that same conversation), until the nightly dream folds open conversations that have been idle for an hour or more.

What the operator gives up by parking is the live tail: those turns now reach the model through memory rather than through conversation history. That is the intended trade at the end of a session, and the reason this is an explicit command rather than something the daemon does on its own.

A conversation runs one turn at a time, and parking counts as one. A `park` sent while a turn is still running in that conversation (from another client, say) waits for the turn to finish, so the drain includes it.

### Schema

```ts
{
  type: "park";
  conversation_id?: string;
}
```

**Send `conversation_id` explicitly.** When it is omitted the daemon falls back to the caller's most recently updated socket conversation, which stops being the right answer the moment your client offers a conversation switcher: after switching into an older thread, "most recently updated" is some other conversation. Send the id you are displaying.

### Example

```json
{ "type": "park", "conversation_id": "e0dbb7bd-2c4f-4a1e-9d3b-7c1f5a0e8b62" }
```

### Reply

Up to one [`finalizing`](./server-messages.md#finalizing) immediately, emitted only when there is something to drain, followed by one [`conversation_parked`](./server-messages.md#conversation_parked).

Three outcomes, and a client should keep them distinct:

- **Drained.** `conversation_parked` with `parked: true` and `turns_parked > 0`.
- **Nothing to do.** `conversation_parked` with `parked: false` and `turns_parked: 0`. Everything was already consolidated. A successful no-op, and no `finalizing` precedes it.
- **Failed.** One [`error`](./server-messages.md#error). The turns are still live and unconsolidated; the operator can retry.
- **No conversation.** With no `conversation_id` and no conversation to fall back to, one `error`: `"No conversation selected."`

The third case is the one worth care. The daemon deliberately does **not** report a failed drain as `parked: false`, because the reason to park is to be told the content is safely in memory, and "nothing happened" must not read as "nothing to do". Don't collapse the two in your UI either.

Parking is idempotent: a second `park` on an already-parked conversation is the no-op case.

Every message that carries a `conversation_id` is checked against the connection's **contact** (the self-contact resolved from its principal). A conversation that belongs to anyone else yields `error: "Conversation not found"`, the same response as an id that doesn't exist, so foreign ids can't be probed.

---

## `ping`

Liveness check. The daemon does nothing other than reply.

### Schema

```ts
{
  type: "ping";
}
```

### Example

```json
{ "type": "ping" }
```

### Reply

One [`pong`](./server-messages.md#pong).

Use this for keep-alive in a TUI sidebar, or as a quick sanity check after reconnect to verify the socket is alive end-to-end before sending real work.

---

## `rename`

Change the title of a specific conversation. Two modes:

- **Manual rename:** `title` is non-empty, the daemon writes it verbatim (after a trim).
- **Auto-titler on demand:** `title` is omitted or empty, the daemon re-runs the auto-titler against the conversation's history. This works even if the conversation has been auto-titled before. The operator is explicitly asking for a re-summary.

Every message that carries a `conversation_id` is checked against the connection's **contact** (the self-contact resolved from its principal). A conversation that belongs to anyone else yields `error: "Conversation not found"`, the same response as an id that doesn't exist, so foreign ids can't be probed.

### Schema

```ts
{
  type: "rename";
  conversation_id?: string;
  title?: string;
}
```

- `conversation_id`: required in practice. The daemon rejects a `rename` without one (`"No conversation selected"`). The CLI passes the active conversation's id; UI clients should do the same.
- `title`: optional. Trimmed; empty after trim is treated as missing (auto-titler runs).

### Example

```json
{ "type": "rename", "conversation_id": "01HXYZ...", "title": "Q2 planning notes" }
```

### Reply

On success: one [`conversation_renamed`](./server-messages.md#conversation_renamed): `source: "manual"` for a supplied title, `source: "auto"` for a re-summarised one.

On failure: one [`error`](./server-messages.md#error). Common causes: missing `conversation_id`, conversation belonging to another contact, auto-titler dispatch failure.

---

## `set_model`

Switch a conversation's model alias. The change persists on the conversation row. Future turns on that conversation use the new alias until it is switched again.

The daemon accepts either a configured alias (e.g. `"sonnet"`) or a direct `provider/model` target (e.g. `"anthropic/claude-3-5-sonnet-20241022"`). For direct targets the daemon verifies the provider is configured; for aliases it verifies the alias resolves.

### Schema

```ts
{
  type: "set_model";
  model: string;
  conversation_id?: string;
}
```

- `model`: required. The alias or `provider/model` target.
- `conversation_id`: optional. When omitted, the daemon picks the principal's most-recent active conversation. When the principal has none, an `error` is returned.

### Example

```json
{ "type": "set_model", "model": "sonnet", "conversation_id": "01HXYZ..." }
```

### Reply

On success: one [`model_set`](./server-messages.md#model_set) carrying the alias plus the resolved `provider/model` target.

On failure: one [`error`](./server-messages.md#error). Causes: unknown alias and not a `provider/model` shape (`Unknown model or alias: "…"`), unknown provider in a `provider/model` (`Provider "…" is not configured.`), or no active conversation to update.

---

## `show_model`

Show one conversation's current alias + resolved `provider/model` target. Read-only. Does not change anything. Used by clients to render a status line / model badge.

### Schema

```ts
{
  type: "show_model";
  conversation_id?: string;
}
```

- `conversation_id`: optional. When omitted, the daemon picks the principal's most recently updated open socket conversation.

### Example

```json
{ "type": "show_model" }
```

### Reply

One [`model_show`](./server-messages.md#model_show), carrying alias + resolved target. When there is no active conversation, `conversation_id`, `alias`, and `resolved` are all null.

On underlying dispatcher failure: one [`error`](./server-messages.md#error).

---

## `upload`

Send the agent a file. Offer it only when `welcome.agent.capabilities` includes `upload`; `welcome.agent.uploads` then gives the size cap and the allowed extensions, so a client can check a file before sending it.

The daemon checks the type, the size and the checksum, scans the file for viruses, and saves it in the agent's `~/Downloads/` without overwriting anything. Until the agent has filed the file somewhere sensible, the person's messages in that conversation carry a short note about it, which the agent sees and the person doesn't.

### Schema

```ts
{
  type: "upload";
  conversation_id: string; // required: the file belongs to a conversation
  filename: string; // only the name is used, never a path
  data: string; // the whole file, base64, no `data:` prefix
  sha256: string; // lowercase hex SHA-256 of the decoded bytes
  message?: string; // words to go with the file; a chat turn follows
  progress?: boolean; // as on `chat`, for that turn
}
```

- `conversation_id`: required, and the caller must own it.
- `filename`: cleaned before use. Path separators, control characters and leading dots go, the extension is lower-cased, and a name that's taken gets ` (2)`, ` (3)` and so on.
- `data`: the whole file in one message. A file at the 10 MiB default cap is about 13.4 MiB of base64, so the line is long; see [overview.md §"Framing rules"](./overview.md#framing-rules).
- `sha256`: worked out from the bytes the client received. The daemon checks it after decoding and refuses the upload on a mismatch.
- `message`: when present and not blank, the daemon runs a chat turn with it after saving the file, exactly as for [`chat`](#chat). When absent, nothing more happens until the next `chat`.

### Example

```json
{
  "type": "upload",
  "conversation_id": "01HXYZ...",
  "filename": "Book1 (3).xlsx",
  "data": "UEsDBBQABgAIAAAAIQ…",
  "sha256": "3a7bd3e2360a3d29eea436fcfb7e44c735d117c42d1c1835420b6b9942dd4f1b",
  "message": "This is the Q3 review data, can you check it?"
}
```

### Reply

One [`upload_saved`](./server-messages.md#upload_saved) once the file is saved. When there's a `message`, the turn's `progress` and `response` follow it, as for `chat`.

On refusal: one [`error`](./server-messages.md#error) whose `message` can be shown to the person as it is, and no turn runs. For example:

- `"That file is 14.2 MB; Robin accepts up to 10 MB."`
- `"Robin doesn't accept .exe files."`
- `"That file failed a virus scan and was not saved."`
- `"The virus scanner couldn't check that file, so it was not saved. Please try again later."`
- `"The file didn't arrive intact. Please try again."` (bad base64 or a checksum mismatch)
- `"This agent doesn't accept files."` (uploads are off)
- `"That file is empty."`
- `"Robin doesn't accept files without an extension."`
- `"An upload needs conversation_id, filename, data and sha256."`
- `"Something went wrong saving that file, so it was not saved."` (an unexpected failure on the daemon; it's logged)
