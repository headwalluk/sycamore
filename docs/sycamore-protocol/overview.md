# Sycamore chat-socket protocol: overview

This is the wire-protocol reference for clients that want to talk to a running Sycamore daemon. Audience: the engineer (human or AI) building a client, such as the [`sycamore-client`](https://github.com/headwalluk/sycamore-client) Go TUI or sycamore-web.

The protocol is the API. There is no parallel HTTP surface for chat. Everything documented here is what an external client gets and nothing more.

## At a glance

- **Transport:** Unix domain socket (`AF_UNIX`, `SOCK_STREAM`).
- **Framing:** Newline-delimited JSON. Each message is exactly one `JSON.stringify`'d object followed by `\n`.
- **Direction:** Full-duplex. Either side can write at any time once connected.
- **Encoding:** UTF-8 throughout. No BOM. Object keys and string values are JSON-standard.
- **Auth:** `SO_PEERCRED` on the connecting socket → POSIX uid → contact-table lookup → resolved principal. No tokens, no challenge/response.
- **Versioning:** A monotonic `protocol_version` integer in `welcome`, currently **3**, plus from protocol 3 a list of named `capabilities` in `welcome.agent`. Gate optional features on `capabilities`, and stay permissive about unknown message kinds and unknown fields. See [_Versioning and capabilities_](#versioning-and-capabilities) below.
- **Slash commands:** Pure client-side UX. The server has no notion of `/info` or `/dream`. It speaks twenty typed client message kinds (see [client-messages.md](./client-messages.md)). Each client decides what slash-command vocabulary to expose to the operator and maps it locally to the right message.

## Discovery: finding the socket

The socket path is resolved by the daemon in this order (first match wins):

1. **Explicit override.** The daemon's `[chat].socket_path` in `~/.sycamore/sycamore.toml`. The daemon doesn't expand `~`, so give an absolute path. Operators almost never set this.
2. **Production default:** `/var/sycamore/<agent_user>.sock`, where `<agent_user>` is the POSIX username the daemon runs as. The parent directory is set up once at install time as `3775 root:sycamore`, so every agent's socket inherits group `sycamore` and only a socket's owner can remove it.
3. **Development default:** `${projectRoot}/var/<agent_user>.sock`, when the daemon is launched out of a checkout via `npm run dev`. Used for in-tree work; not used by the systemd unit.

The daemon creates the socket with mode `0660`, so only the agent user and members of the socket's group can connect. Under `/var/sycamore/` that group is `sycamore`. An operator who points `socket_path` somewhere else can name a shared group with `[chat].socket_group`.

Client implementations should accept the socket path as a configuration knob (CLI flag, GUI preferences, env var, your call) and default to `/var/sycamore/<agent_user>.sock`. Most operators want to connect to exactly one running agent at a time, so a sensible default is _"the unique `*.sock` in `/var/sycamore/`"_. Where there is more than one, prompt the operator to pick.

## Auth: how the daemon decides who you are

The daemon reads `SO_PEERCRED` on accept (Linux) to learn the connecting process's uid. It then looks up the connecting OS user's name in the address book: a contact with a `posix_login` identifier matching it, marked gateway-allowed. That contact's linked principal is the connection's identity.

Over SSH the same rule applies, because the process that connects is on the daemon host. With streamlocal forwarding (`ssh -L /tmp/zee.sock:/var/sycamore/zee.sock person@host`), the connecting process is that person's sshd session, so the daemon sees their uid. This is how sycamore-web works: it connects as each person's own POSIX account, and each person needs their own contact with a matching `posix_login`.

Three things follow from this:

1. **There is no client-side credential.** You do not send a token, password, or API key. The kernel tells the daemon your uid; the daemon trusts the kernel.
2. **Permission failures show up before you have a chance to authenticate.** If the kernel denies the `connect(2)` itself because your uid is not in the `sycamore` group, your client gets `EACCES`. Surface this as _"you are not in the sycamore group. Add the user with `sudo usermod -aG sycamore $USER` and log out / back in."_
3. **Dev/test fallback.** When the daemon is running with `NODE_ENV=development` or `test` and peer resolution fails (e.g. the connecting uid has no matching contact yet), the daemon falls back to a hardcoded _dev principal_ and lets the connection through. In production (including an unset `NODE_ENV`), the daemon writes one `{type: "error"}` message explaining the failure and closes the socket.

## Connection lifecycle

```
client                                              daemon
  │                                                   │
  ├── connect(2) ────────────────────────────────────►│
  │                                                   │  reads SO_PEERCRED
  │                                                   │  resolves uid → principal
  │◄──────────────────────── { "type": "welcome", … } │
  │                                                   │
  │── { "type": "chat", "message": "…" } ────────────►│
  │                                                   │  dispatches Flow A
  │                                                   │  (LLM round-trip, tool loop)
  │◄──────────────────── { "type": "response", … }    │
  │                                                   │  (also: per-event side-channel
  │                                                   │   messages like `finalizing`
  │                                                   │   or `conversation_renamed`)
  │                                                   │
  │── { "type": "ping" } ────────────────────────────►│
  │◄──────────────────── { "type": "pong" }           │
  │                                                   │
  └── close(2) ──────────────────────────────────────►│
```

The connection is long-lived. There is no per-request handshake beyond the initial welcome. Wait for `welcome` before sending anything: a message that arrives before authentication has finished gets `{type: "error", message: "Not authenticated"}`. Idle connections are not pruned by the daemon. You can hold one open for hours.

## Framing rules

- Outgoing: write `JSON.stringify(msg) + "\n"`. Exactly one message per write. The `\n` is mandatory; the daemon's parser slices on `\n` and discards leading/trailing whitespace on each line.
- Incoming: read until you see `\n`. Strip the `\n`, then `JSON.parse` what's left. Empty lines (a bare `\n`) are valid and should be skipped. They are not an error.
- Messages can arrive concatenated in a single `read(2)` (the daemon may send several within a few hundred microseconds of each other). Your reader needs a buffer that accumulates partial reads and yields complete lines, not a one-`read`-one-message assumption. In Go, `bufio.Scanner` with the default split function (`bufio.ScanLines`) does the right thing out of the box.
- There is no message-length prefix and no per-message envelope. Trust the JSON.
- The daemon caps the length of a line it receives, counted in characters after UTF-8 decoding: 4 MiB, or, when uploads are on, enough for the largest allowed file in base64 plus 8 MiB. A longer line is dropped with `{type: "error", message: "That message is too large to send."}` and the connection stays open.

Single messages are typically short: a few hundred bytes for slash-command replies, a few kilobytes for chat responses, up to tens or hundreds of KB when a `response` carries large `tool_use` blocks, or a `history_page` carries `ImageBlock` content. The largest line the server sends is an `attachment_data`, which carries a whole file in base64: 4/3 of `welcome.agent.attachments.max_bytes`, so about 13.4 MiB at the default 10 MiB and about 86 MiB at the 64 MiB ceiling. Size the read buffer for that (in Go, `bufio.Scanner.Buffer` with a cap of at least that, such as 96 MiB). A 64 KB default will truncate image-bearing responses, and a few MB isn't enough once attachments are on.

## Message kinds

Every message has a `type: string` discriminator field. The full table:

### Client → Server

| `type`             | Purpose                                                           | Doc                                                                          |
| ------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `chat`             | Send a user turn into the conversation, expect a `response` back  | [client-messages.md#chat](./client-messages.md#chat)                         |
| `new`              | Start a fresh conversation; fold the one being left in background | [client-messages.md#new](./client-messages.md#new)                           |
| `park`             | Fold a conversation into memory, leaving it open                  | [client-messages.md#park](./client-messages.md#park)                         |
| `finalize`         | Close a named conversation, folding or discarding its tail        | [client-messages.md#finalize](./client-messages.md#finalize)                 |
| `ping`             | Liveness check                                                    | [client-messages.md#ping](./client-messages.md#ping)                         |
| `capture`          | Toggle per-connection request/response capture to disk            | [client-messages.md#capture](./client-messages.md#capture)                   |
| `models`           | List configured model aliases                                     | [client-messages.md#models](./client-messages.md#models)                     |
| `set_model`        | Switch a conversation's model alias                               | [client-messages.md#set_model](./client-messages.md#set_model)               |
| `show_model`       | Show the current conversation's alias + resolved target           | [client-messages.md#show_model](./client-messages.md#show_model)             |
| `info`             | Snapshot of the current conversation (turn count, tokens, locale) | [client-messages.md#info](./client-messages.md#info)                         |
| `dream`            | Run a memory-consolidation pass synchronously                     | [client-messages.md#dream](./client-messages.md#dream)                       |
| `rename`           | Rename a conversation (manual title, or re-run auto-titler)       | [client-messages.md#rename](./client-messages.md#rename)                     |
| `history`          | Fetch a page of a conversation's past messages                    | [client-messages.md#history](./client-messages.md#history)                   |
| `conversations`    | List the caller's conversations, newest first                     | [client-messages.md#conversations](./client-messages.md#conversations)       |
| `avatar`           | Fetch the agent's avatar image                                    | [client-messages.md#avatar](./client-messages.md#avatar)                     |
| `upload`           | Send the agent a file, optionally with a message                  | [client-messages.md#upload](./client-messages.md#upload)                     |
| `attachment_fetch` | Fetch the bytes of a file the agent attached to a reply           | [client-messages.md#attachment_fetch](./client-messages.md#attachment_fetch) |
| `client_hello`     | Say what this client can show (`forms`)                           | [client-messages.md#client_hello](./client-messages.md#client_hello)         |
| `form_request`     | Open a helper's setup form for the person (`/setup`)              | [client-messages.md#form_request](./client-messages.md#form_request)         |
| `form_submit`      | Answer a form: OK with values, or Cancel                          | [client-messages.md#form_submit](./client-messages.md#form_submit)           |

Any other `type` value receives `{type: "error", message: "Unknown message type"}` and the connection stays open.

### Server → Client

| `type`                   | Purpose                                                                  | Doc                                                                                      |
| ------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `welcome`                | First message after auth: principal, active conversation, agent profile  | [server-messages.md#welcome](./server-messages.md#welcome)                               |
| `response`               | Result of a `chat` message (after the tool loop completes)               | [server-messages.md#response](./server-messages.md#response)                             |
| `progress`               | A step in a running `chat` turn, when the `chat` asked for progress      | [server-messages.md#progress](./server-messages.md#progress)                             |
| `error`                  | Anything went wrong: bad JSON, unknown type, dispatch failure            | [server-messages.md#error](./server-messages.md#error)                                   |
| `pong`                   | Reply to `ping`                                                          | [server-messages.md#pong](./server-messages.md#pong)                                     |
| `new_conversation`       | Acknowledges `new`; carries the new `conversation_id`                    | [server-messages.md#new_conversation](./server-messages.md#new_conversation)             |
| `conversation_parked`    | Reply to `park`; reports how many turns were folded into memory          | [server-messages.md#conversation_parked](./server-messages.md#conversation_parked)       |
| `conversation_finalized` | Reply to `finalize`; reports turns folded or discarded                   | [server-messages.md#conversation_finalized](./server-messages.md#conversation_finalized) |
| `finalizing`             | "Folding a conversation into memory, give me a few seconds"              | [server-messages.md#finalizing](./server-messages.md#finalizing)                         |
| `capture_status`         | Reply to every `capture` action (on/off/flush/status)                    | [server-messages.md#capture_status](./server-messages.md#capture_status)                 |
| `models_list`            | Reply to `models`                                                        | [server-messages.md#models_list](./server-messages.md#models_list)                       |
| `model_set`              | Reply to `set_model`                                                     | [server-messages.md#model_set](./server-messages.md#model_set)                           |
| `model_show`             | Reply to `show_model`                                                    | [server-messages.md#model_show](./server-messages.md#model_show)                         |
| `info_response`          | Reply to `info`                                                          | [server-messages.md#info_response](./server-messages.md#info_response)                   |
| `dream_result`           | Reply to `dream`                                                         | [server-messages.md#dream_result](./server-messages.md#dream_result)                     |
| `conversation_renamed`   | Title changed: either reply to `rename` or unsolicited (auto-titler)     | [server-messages.md#conversation_renamed](./server-messages.md#conversation_renamed)     |
| `history_page`           | Reply to `history`                                                       | [server-messages.md#history_page](./server-messages.md#history_page)                     |
| `conversations_list`     | Reply to `conversations`                                                 | [server-messages.md#conversations_list](./server-messages.md#conversations_list)         |
| `avatar_image`           | Reply to `avatar`; the image as base64, or `null`                        | [server-messages.md#avatar_image](./server-messages.md#avatar_image)                     |
| `upload_saved`           | Reply to `upload`; the file was scanned and saved                        | [server-messages.md#upload_saved](./server-messages.md#upload_saved)                     |
| `attachment_data`        | Reply to `attachment_fetch`; the file as base64                          | [server-messages.md#attachment_data](./server-messages.md#attachment_data)               |
| `client_hello_ack`       | Reply to `client_hello`; capabilities accepted, forms waiting            | [server-messages.md#client_hello_ack](./server-messages.md#client_hello_ack)             |
| `form`                   | A form to show the person                                                | [server-messages.md#form](./server-messages.md#form)                                     |
| `form_status`            | Outcome of `form_submit`, or a form closed (answered elsewhere, expired) | [server-messages.md#form_status](./server-messages.md#form_status)                       |

## Concurrency and ordering

The daemon dispatches each incoming client message **without waiting for the previous one to finish.** Concretely: if the client sends `chat`, then `ping`, the daemon will start the `chat` handler (which may take 30+ seconds for a multi-tool round-trip) and immediately also start the `ping` handler. The `pong` will arrive long before the `response`.

There is **no per-request correlation ID** in the protocol. Replies are correlated to requests by `type` alone. The exceptions are `attachment_fetch`, whose `attachment_data` and `error` both carry the `attachment_id`, so a client can have several fetches in flight, and forms: every form message carries its `form_id`; a `form_request` may carry a client-chosen `request_id`, echoed on the `form` or `error` that answers it; and an `error` answering a `form_submit` carries the `form_id` as `request_id`. A client shouldn't treat an `error` with `request_id` as the end of a chat turn. For singleton requests (`info`, `models`, `dream`, …) this is fine. The client can keep one in-flight at a time. For `chat`, the `response` carries `conversation_id` and `turn_id` so a client maintaining multiple conversations can route the response to the right UI surface.

**Recommended client model:** serialise requests within a single connection. Send the next request only after the previous reply has arrived (or its timeout has elapsed). If a client genuinely needs interleaving (e.g. _"poll `/info` while a long `chat` completes"_), buffer everything that isn't the expected reply and dispatch each by `type`. The daemon will not reorder its own writes; messages emitted earlier are written to the socket first.

The daemon bounds how much work it holds:

- **Requests in flight.** At most 32 messages can be running on one connection, and 256 across the daemon. A message over either budget isn't queued: the daemon answers it at once with `{type: "error"}` ("Too many requests are still running on this connection…" or "The agent is handling too many requests right now…"), and the client can send it again once some replies have arrived. A refused `attachment_fetch` carries its `attachment_id`, like any other error answering a fetch. Serialised clients never get near this.
- **Replies the client doesn't read.** A connection whose unread replies stay above 16 MiB for 30 seconds is closed, and so is one whose unread replies pass 256 MiB. A single large reply (an `attachment_data` near its size ceiling, say) is fine as long as the client keeps reading. Read the socket continuously, even while the user isn't looking.

Side-channel messages can also arrive unsolicited:

- `conversation_renamed` with `source: "auto"`: fires after a chat turn when the auto-titler decides the conversation has earned a title. It arrives after that turn's `response`.
- `finalizing`: fires when `new`, `park` or `finalize` starts a non-trivial consolidation pass on the conversation.
- `progress`: fires during a `chat` that set `progress: true`, once per model narration and per tool start and end.

All of these are informational. A client that doesn't care can ignore the `type` and keep going.

## Error model

The daemon emits `{type: "error", message: <string>}` for:

- **Malformed JSON** on a received line: `"Invalid JSON"`.
- **Unknown message type:** `"Unknown message type"`.
- **Wrong shape:** a line that is valid JSON but not an object, has no string `type`, or carries a field of the wrong type (`"A message must be a JSON object"`, `"chat: message must be a string"`, `"history: limit must be a number"` and so on). Nothing is dispatched and the connection stays open.
- **Auth refusal (production only):** `"Connection rejected: …"` (or `"Authentication failed."` when the peer credentials can't be read) followed by an immediate close.
- **Sent before `welcome`:** `"Not authenticated"`.
- **Missing context:** `"No active conversation to set model on."`, `"Conversation not found"`, `"No conversation selected"`, etc. The handler that emitted the error returns; the connection stays open.
- **Writing into the inner monologue:** `"The inner monologue is read-only. Nobody can send messages into it."` See [client-messages.md](./client-messages.md#conversation-access).
- **Dispatch failures:** the verbatim error message from the provider, tool, or DB layer. Use this for human display only. The wire format does not classify failures.

There are no error codes. `error.message` is human-readable English; clients should display it verbatim and treat it as opaque programmatically. If you need to branch on _kinds_ of failure (e.g. "rate-limited, retry later" vs "model not configured, prompt the operator"), you'll have to substring-match. There is no structured alternative today.

Network-layer failures (`ECONNRESET`, `EPIPE`, `ENOENT` on connect, `EACCES` on connect) are handled by the OS, not the protocol. Treat them the same as a normal connection-died and offer the operator a reconnect.

## Versioning and capabilities

Two signals in `welcome` tell a client what the daemon can do.

- **`protocol_version`** is a monotonic integer. `1` was the original, `2` added `history` / `conversations`, and `3` added `welcome.agent` and the `avatar` / `avatar_image` pair. From protocol 3 it is bumped only for changes existing clients must adapt to.
- **`welcome.agent.capabilities`** (protocol 3 onwards) lists optional features by name. A new optional feature adds a name here instead of bumping the version. Names are lowercase `snake_case`.

| Capability      | Feature                                                                                                                                                | Since             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| `conversations` | `conversations` → `conversations_list`                                                                                                                 | protocol 2        |
| `history`       | `history` → `history_page`                                                                                                                             | protocol 2        |
| `park`          | `park` → `conversation_parked`                                                                                                                         | v0.49.0 (no bump) |
| `finalize`      | `finalize` → `conversation_finalized`                                                                                                                  | v0.58.0 (no bump) |
| `progress`      | `progress: true` on `chat`, and `progress` replies                                                                                                     | v0.50.0 (no bump) |
| `avatar`        | `avatar` → `avatar_image`; only when one is set                                                                                                        | protocol 3        |
| `locale`        | `locale` on `welcome`, `history_page`, `new_conversation`                                                                                              | v0.62.0 (no bump) |
| `upload`        | `upload` → `upload_saved`; only when uploads are on                                                                                                    | v0.64.0 (no bump) |
| `attachments`   | `attachments` on `response` and `history_page`, and `attachment_fetch` → `attachment_data`; only when attachments are on                               | v0.69.0 (no bump) |
| `forms`         | `client_hello` / `client_hello_ack`, `form` / `form_submit` / `form_status`, `form_request`, `pending_forms` on `history_page`; only when forms are on | v1.1.0 (no bump)  |

The features that predate protocol 3 are listed too, so a protocol-3 client can rely on `capabilities` alone. Against an older daemon with no `agent` object, fall back to `protocol_version`: `2` means `conversations` and `history` are available, and nothing else can be assumed.

## Forward compatibility

Client implementations should follow three rules to age gracefully across daemon upgrades:

1. **Ignore unknown top-level fields.** New fields will be added to existing messages over time (e.g. `response` gained `usage.cacheReadTokens` in M28). A client that hard-rejects unknown fields will break on every daemon point release.
2. **Ignore unknown `type` values.** If the daemon emits a new server-message kind your client doesn't understand, log it and move on. Do not treat it as an error.
3. **Ignore unknown capability names.** `capabilities` will grow; only act on the names you know.

## Wire-format wart: naming convention

Most wire fields are `snake_case`: `conversation_id`, `turn_id`, `elapsed_ms`, `stop_reason`, `consolidation_watermark`, …

But the `usage` object embedded in a `response` is `camelCase`: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`.

This is a vestige of `CanonicalUsage` being shared with internal types and not getting a wire-format remap on its way out. It is unlikely to change without a coordinated protocol bump. Go clients should set the struct tags accordingly:

```go
type Usage struct {
    InputTokens      int `json:"inputTokens"`
    OutputTokens     int `json:"outputTokens"`
    CacheReadTokens  int `json:"cacheReadTokens,omitempty"`
    CacheWriteTokens int `json:"cacheWriteTokens,omitempty"`
}
```

Every other field in this protocol uses `snake_case`.

## What clients are responsible for

- **Slash-command parsing.** The CLI maps `/info` to `{type: "info"}`, `/model claude-sonnet` to `{type: "set_model", model: "claude-sonnet"}`, etc. Each Go client builds its own slash vocabulary. See [go-cookbook.md](./go-cookbook.md) for the conventional mapping.
- **Content-block rendering.** A `response.content` is `ContentBlock[]`: text, tool-use, tool-result, image. In practice a `response` carries `text` and `tool_use` blocks; tool results are stored but not sent. Clients decide how to render each kind. TUI clients typically show `text` and summarise `tool_use` as `[tool: <name>]`. GUI clients can lay them out richly.
- **Reconnection.** If the socket closes (daemon restart, network glitch on a forwarded socket), the client reconnects, gets a fresh `welcome`, and resumes from the conversation `welcome.conversation_id` points at. There is no replay of missed messages. They were on stdout-of-the-daemon, and they're gone. Long-running `chat` calls in-flight at disconnect time are lost.
- **Capture-toggle UX.** The `capture` mechanism is per-connection; clients that expose it should make it obvious that switching it on doesn't capture retroactively.
- **Display formatting.** Stop reasons, model names, token counts, timestamps: the wire format gives you the raw values. How you render them (humans like `2.3s`, machines like `2300ms`) is up to you.

## What the daemon does **not** do

Things that may surprise a client author coming from a typical web API:

- **No streaming chunks.** A `chat` request gets _one_ `response` message back when the entire tool loop is done. There is no token-by-token stream. If a chat takes 45 seconds because of three tool round-trips, you wait 45 seconds and then get the whole thing. Set `progress: true` on the `chat` to see each tool round as it happens (see [`progress`](./server-messages.md#progress)); a single model call still shows nothing until it returns.
- **No request IDs.** As above, replies are correlated by `type`.
- **No request multiplexing.** Each connection is one principal and one address-book identity. One connection can address several conversations by `conversation_id`, but with no request ids it's simpler to open a connection per conversation you want busy at once. They all map to the same principal (per uid).
- **No subscription model.** There is no _"subscribe to events for conversation X"_. Chat is request/response with occasional side-channel pushes. Background events (event triggers, program runs) do not surface on the chat socket; they leave their results in the conversation database for the next `chat` to pick up via memory.

## Where to go next

- [client-messages.md](./client-messages.md): every message the client can send, with JSON schemas and examples.
- [server-messages.md](./server-messages.md): every message the server can send, with JSON schemas and examples.
- [go-cookbook.md](./go-cookbook.md): Go worked examples: connect-and-chat, slash-command mapping, capture, reconnect, error handling.
