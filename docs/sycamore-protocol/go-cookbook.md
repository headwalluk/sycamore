# Sycamore chat-socket protocol: Go cookbook

Worked examples for the Go client. The shape this document assumes:

- One `sycamore-client` repository with three Go modules: a `core` package that owns the wire protocol (connect, send, receive, type definitions), a TUI binary, and a GUI binary that both depend on `core`.
- `core` is the source of truth for protocol bindings. Both apps speak the daemon only through `core`.
- Standard library plus a renderer of your choice (`bubbletea` for the TUI, `fyne` / `wails` / similar for the GUI). The wire layer needs only `net`, `bufio`, `encoding/json`.

Examples below are illustrative. They are written to teach the protocol, not to be drop-in production code. They omit context cancellation, telemetry, and error wrapping that a real implementation needs.

For protocol fundamentals see [overview.md](./overview.md). For complete message schemas see [client-messages.md](./client-messages.md) and [server-messages.md](./server-messages.md).

---

## 1. Type definitions

Mirror the wire schema as plain Go structs. Discriminated unions in Go come out as one envelope struct per message kind plus a manual dispatch on the `Type` field.

```go
package core

import "encoding/json"

// ── Common ──────────────────────────────────────────────────────────

type ContentBlock struct {
    Type string `json:"type"` // "text" | "tool_use" | "tool_result" | "image"

    // text
    Text string `json:"text,omitempty"`

    // tool_use
    ID    string         `json:"id,omitempty"`
    Name  string         `json:"name,omitempty"`
    Input map[string]any `json:"input,omitempty"`

    // tool_result
    ToolUseID string          `json:"tool_use_id,omitempty"`
    Content   json.RawMessage `json:"content,omitempty"` // string OR []ContentBlock
    IsError   bool            `json:"is_error,omitempty"`

    // image
    MediaType string `json:"media_type,omitempty"`
    Data      string `json:"data,omitempty"` // base64
}

type Usage struct {
    InputTokens      int `json:"inputTokens"`
    OutputTokens     int `json:"outputTokens"`
    CacheReadTokens  int `json:"cacheReadTokens,omitempty"`
    CacheWriteTokens int `json:"cacheWriteTokens,omitempty"`
}

// ── Client → Server ─────────────────────────────────────────────────

type ClientMessage struct {
    Type            string `json:"type"`
    Message         string `json:"message,omitempty"`           // chat
    ConversationID  string `json:"conversation_id,omitempty"`   // chat, new, info, set_model, show_model, rename, park, finalize, history, upload, attachment_fetch
    Memory          string `json:"memory,omitempty"`            // finalize: "fold" (default) or "discard"
    Progress        bool   `json:"progress,omitempty"`          // chat
    Action          string `json:"action,omitempty"`            // capture
    Model           string `json:"model,omitempty"`             // set_model
    Title           string `json:"title,omitempty"`             // rename
    BeforeSequence  *int   `json:"before_sequence,omitempty"`   // history
    Limit           int    `json:"limit,omitempty"`             // history, conversations
    BeforeUpdatedAt string `json:"before_updated_at,omitempty"` // conversations
    Filename        string `json:"filename,omitempty"`          // upload
    Data            string `json:"data,omitempty"`              // upload: base64, no data: prefix
    SHA256          string `json:"sha256,omitempty"`            // upload: lowercase hex of the decoded bytes
    AttachmentID    string `json:"attachment_id,omitempty"`     // attachment_fetch
}

// ── Server → Client (one struct per kind, dispatch on Type) ────────

type Welcome struct {
    Type              string  `json:"type"`
    ProtocolVersion   int     `json:"protocol_version"`
    Principal         string  `json:"principal"`
    PrincipalID       string  `json:"principal_id"`
    ConversationID    *string `json:"conversation_id"`    // nullable
    ConversationTitle *string `json:"conversation_title"` // nullable
    Locale            string  `json:"locale"`             // `locale` capability; empty on older daemons
    LocaleSource      string  `json:"locale_source"`
    Agent             *Agent  `json:"agent,omitempty"`    // protocol 3 onwards
}

type Agent struct {
    Name            string            `json:"name"`
    DisplayName     string            `json:"display_name,omitempty"`
    Tagline         string            `json:"tagline,omitempty"`
    AccentColor     string            `json:"accent_color,omitempty"` // "#RRGGBB"
    Avatar          *AgentAvatar      `json:"avatar,omitempty"`
    SycamoreVersion string            `json:"sycamore_version,omitempty"`
    Capabilities    []string          `json:"capabilities"`
    Uploads         *AgentUploads     `json:"uploads,omitempty"`     // only with the `upload` capability
    Attachments     *AgentAttachments `json:"attachments,omitempty"` // only with the `attachments` capability
}

type AgentUploads struct {
    MaxBytes   int      `json:"max_bytes"`
    Extensions []string `json:"extensions"` // lower case, no dot
}

type AgentAttachments struct {
    MaxBytes int `json:"max_bytes"` // size your read buffer from this (see §2)
}

type AttachmentInfo struct {
    ID        string `json:"id"`
    Filename  string `json:"filename"`
    Mime      string `json:"mime"`
    SizeBytes int    `json:"size_bytes"`
    SHA256    string `json:"sha256"`
    ExpiresAt string `json:"expires_at"` // UTC ISO
    Expired   bool   `json:"expired"`    // listed, but can no longer be fetched
}

type AgentAvatar struct {
    SHA256 string `json:"sha256"`
    Mime   string `json:"mime"`
    Width  int    `json:"width"`
    Height int    `json:"height"`
    Bytes  int    `json:"bytes"`
}

type Response struct {
    Type           string           `json:"type"`
    ConversationID string           `json:"conversation_id"`
    TurnID         string           `json:"turn_id"`
    Content        []ContentBlock   `json:"content"`
    Attachments    []AttachmentInfo `json:"attachments,omitempty"` // files attached during the turn
    StopReason     *string          `json:"stop_reason"`
    Model          string           `json:"model"`
    Provider       string           `json:"provider"`
    Usage          Usage            `json:"usage"`
    ElapsedMS      int              `json:"elapsed_ms"`
}

type Error struct {
    Type         string `json:"type"`
    Message      string `json:"message"`
    AttachmentID string `json:"attachment_id,omitempty"` // set when it answers an attachment_fetch
}

type UploadSaved struct {
    Type           string `json:"type"`
    ConversationID string `json:"conversation_id"`
    UploadID       string `json:"upload_id"`
    Filename       string `json:"filename"` // the name it was saved under; may differ from the one sent
    SavedPath      string `json:"saved_path"`
    SizeBytes      int    `json:"size_bytes"`
}

type AttachmentData struct {
    Type           string `json:"type"`
    ConversationID string `json:"conversation_id"`
    AttachmentID   string `json:"attachment_id"`
    Filename       string `json:"filename"`
    Mime           string `json:"mime"`
    SHA256         string `json:"sha256"`
    Data           string `json:"data"` // base64, no data: prefix: the whole file on one line
}

type Pong struct {
    Type string `json:"type"`
}

type NewConversation struct {
    Type           string `json:"type"`
    ConversationID string `json:"conversation_id"`
    Locale         string `json:"locale"`        // `locale` capability
    LocaleSource   string `json:"locale_source"`
}

type ConversationParked struct {
    Type              string  `json:"type"`
    ConversationID    string  `json:"conversation_id"`
    ConversationTitle *string `json:"conversation_title"` // nullable
    Parked            bool    `json:"parked"`             // false = nothing above the watermark
    TurnsParked       int     `json:"turns_parked"`
}

type ConversationFinalized struct {
    Type              string  `json:"type"`
    ConversationID    string  `json:"conversation_id"`
    ConversationTitle *string `json:"conversation_title"` // nullable
    Memory            string  `json:"memory"`             // "fold" or "discard"
    TurnsFolded       int     `json:"turns_folded"`
    TurnsDiscarded    int     `json:"turns_discarded"`
}

type Finalizing struct {
    Type           string `json:"type"`
    ConversationID string `json:"conversation_id"`
}

type CaptureStatus struct {
    Type      string `json:"type"`
    Enabled   bool   `json:"enabled"`
    FileCount int    `json:"file_count"`
    Directory string `json:"directory"`
}

type ModelsList struct {
    Type    string  `json:"type"`
    Aliases []Alias `json:"aliases"`
    Current *string `json:"current"`
}

type Alias struct {
    Name   string `json:"name"`
    Target string `json:"target"`
}

type ModelSet struct {
    Type     string `json:"type"`
    Model    string `json:"model"`
    Resolved string `json:"resolved"`
}

type ModelShow struct {
    Type           string  `json:"type"`
    ConversationID *string `json:"conversation_id"`
    Alias          *string `json:"alias"`
    Resolved       *string `json:"resolved"`
}

type InfoResponse struct {
    Type                    string  `json:"type"`
    ConversationID          *string `json:"conversation_id"`
    ConversationTitle       *string `json:"conversation_title"`
    ModelAlias              *string `json:"model_alias"`
    ModelResolved           *string `json:"model_resolved"`
    TurnCount               int     `json:"turn_count"`
    EstimatedTokens         int     `json:"estimated_tokens"`
    ConsolidationWatermark  int     `json:"consolidation_watermark"`
    ConsolidationThreshold  int     `json:"consolidation_threshold"`
    Locale                  string  `json:"locale"`
    LocaleSource            string  `json:"locale_source"` // "conversation" | "global" | "host" | "fallback"
}

type DreamResult struct {
    Type                 string   `json:"type"`
    Dreamed              bool     `json:"dreamed"`
    FilesProcessed       int      `json:"files_processed"`
    LongTermUpdated      bool     `json:"long_term_updated"`
    CoreUpdated          bool     `json:"core_updated"`
    BioUpdates           []string `json:"bio_updates"`
    HeadlinesRegenerated []string `json:"headlines_regenerated"`
    DurationMS           int      `json:"duration_ms"`
}

type ConversationRenamed struct {
    Type           string `json:"type"`
    ConversationID string `json:"conversation_id"`
    Title          string `json:"title"`
    Source         string `json:"source"` // "auto" | "manual"
}

// One struct for all three progress kinds; branch on Kind.
type Progress struct {
    Type           string `json:"type"`
    ConversationID string `json:"conversation_id"`
    TurnID         string `json:"turn_id"`
    Round          int    `json:"round"`
    Kind           string `json:"kind"` // "assistant_text" | "tool_start" | "tool_end"
    Text           string `json:"text,omitempty"`          // assistant_text
    ToolUseID      string `json:"tool_use_id,omitempty"`   // tool_start, tool_end
    ToolName       string `json:"tool_name,omitempty"`     // tool_start, tool_end
    InputSummary   string `json:"input_summary,omitempty"` // tool_start
    IsError        bool   `json:"is_error,omitempty"`      // tool_end
    ElapsedMS      int    `json:"elapsed_ms,omitempty"`    // tool_end
}

type HistoryPage struct {
    Type           string          `json:"type"`
    ConversationID string          `json:"conversation_id"`
    Locale         string          `json:"locale"`        // `locale` capability
    LocaleSource   string          `json:"locale_source"`
    Messages       []HistoryRecord `json:"messages"`
    HasMore        bool            `json:"has_more"`
    OldestSequence *int            `json:"oldest_sequence"` // nullable
}

type HistoryRecord struct {
    Role        string           `json:"role"` // "user" | "assistant"
    Content     []ContentBlock   `json:"content"`
    Sequence    int              `json:"sequence"`
    TurnID      string           `json:"turn_id"`
    CreatedAt   string           `json:"created_at"`
    Model       string           `json:"model,omitempty"`       // assistant only
    Provider    string           `json:"provider,omitempty"`    // assistant only
    Attachments []AttachmentInfo `json:"attachments,omitempty"` // assistant only
}

type ConversationsList struct {
    Type          string                `json:"type"`
    Conversations []ConversationSummary `json:"conversations"`
    HasMore       bool                  `json:"has_more"`
}

type ConversationSummary struct {
    ID         string  `json:"id"`
    Title      *string `json:"title"` // nullable
    UpdatedAt  string  `json:"updated_at"`
    ModelAlias string  `json:"model_alias"`
    TurnCount  int     `json:"turn_count"`
}

type AvatarImage struct {
    Type   string `json:"type"`
    Avatar *struct {
        SHA256 string `json:"sha256"`
        Mime   string `json:"mime"`
        Width  int    `json:"width"`
        Height int    `json:"height"`
        Data   string `json:"data"` // base64, no data: prefix
    } `json:"avatar"` // nil when no avatar is configured
}
```

The `ContentBlock` shape is one struct with all possible fields rather than a sealed interface. JSON's "additional fields are ignored" semantics make this idiomatic: you marshal a `tool_use`-shaped block with only the relevant fields populated, and the JSON output omits the `omitempty` zeroes. Use `block.Type` to branch.

---

## 2. Hello-world: connect, welcome, chat, response

```go
package core

import (
    "bufio"
    "encoding/json"
    "fmt"
    "io"
    "net"
)

// Connect opens the chat socket and returns a reader of incoming server
// messages plus a sender for outgoing client messages. The reader closes
// when the socket closes.
func Connect(socketPath string) (*Client, error) {
    conn, err := net.Dial("unix", socketPath)
    if err != nil {
        return nil, fmt.Errorf("dial %s: %w", socketPath, err)
    }

    scanner := bufio.NewScanner(conn)
    // Allow large messages — image-bearing responses can exceed the
    // 64 KB default. The cap must fit the largest line the daemon sends:
    // an attachment_data line carries a whole file in base64 (4/3 of
    // welcome.agent.attachments.max_bytes, up to 64 MiB of file). The
    // buffer only grows as far as a line needs, so a high cap costs nothing.
    scanner.Buffer(make([]byte, 0, 64*1024), 96*1024*1024)

    return &Client{conn: conn, scanner: scanner}, nil
}

type Client struct {
    conn    net.Conn
    scanner *bufio.Scanner
}

// Send writes one client message as newline-delimited JSON.
func (c *Client) Send(msg ClientMessage) error {
    encoded, err := json.Marshal(msg)
    if err != nil {
        return err
    }
    if _, err := c.conn.Write(append(encoded, '\n')); err != nil {
        return err
    }
    return nil
}

// Recv reads the next server message. Returns the decoded type-specific
// value and the raw type string. Use the type string to dispatch.
func (c *Client) Recv() (string, json.RawMessage, error) {
    if !c.scanner.Scan() {
        if err := c.scanner.Err(); err != nil {
            return "", nil, err
        }
        return "", nil, io.EOF
    }
    line := c.scanner.Bytes()
    if len(line) == 0 {
        return c.Recv() // skip blank lines
    }

    var head struct {
        Type string `json:"type"`
    }
    if err := json.Unmarshal(line, &head); err != nil {
        return "", nil, fmt.Errorf("malformed server message: %w", err)
    }

    // Return a copy — scanner.Bytes() is invalidated by the next Scan.
    raw := make(json.RawMessage, len(line))
    copy(raw, line)
    return head.Type, raw, nil
}

func (c *Client) Close() error { return c.conn.Close() }
```

The complete hello-world driver:

```go
func main() {
    client, err := core.Connect("/var/sycamore/coop.sock")
    if err != nil {
        log.Fatal(err)
    }
    defer client.Close()

    // 1. Receive welcome.
    kind, raw, err := client.Recv()
    if err != nil {
        log.Fatal(err)
    }
    if kind != "welcome" {
        log.Fatalf("expected welcome, got %s: %s", kind, raw)
    }
    var welcome core.Welcome
    _ = json.Unmarshal(raw, &welcome)
    fmt.Printf("Connected as %s\n", welcome.Principal)
    if welcome.ConversationTitle != nil {
        fmt.Printf("Resumed: %s\n", *welcome.ConversationTitle)
    } else {
        fmt.Println("No active conversation — first message starts one.")
    }

    // 2. Send a chat message.
    if err := client.Send(core.ClientMessage{
        Type:    "chat",
        Message: "What's the weather in Stockholm today?",
    }); err != nil {
        log.Fatal(err)
    }

    // 3. Read messages until we get a response (or an error).
    for {
        kind, raw, err := client.Recv()
        if err != nil {
            log.Fatal(err)
        }
        switch kind {
        case "conversation_renamed":
            var renamed core.ConversationRenamed
            _ = json.Unmarshal(raw, &renamed)
            fmt.Printf("(auto-title: %s)\n", renamed.Title)
            // Only reached if the title lands first; see the note below.
        case "response":
            var resp core.Response
            _ = json.Unmarshal(raw, &resp)
            renderResponse(resp)
            return
        case "error":
            var e core.Error
            _ = json.Unmarshal(raw, &e)
            log.Fatalf("daemon error: %s", e.Message)
        default:
            log.Printf("unexpected message kind: %s", kind)
        }
    }
}

func renderResponse(r core.Response) {
    for _, block := range r.Content {
        switch block.Type {
        case "text":
            fmt.Println(block.Text)
        case "tool_use":
            fmt.Printf("[tool: %s]\n", block.Name)
        case "tool_result":
            fmt.Printf("[tool result for %s]\n", block.ToolUseID)
        case "image":
            fmt.Printf("[image: %s, %d bytes]\n", block.MediaType, len(block.Data))
        }
    }
    fmt.Printf("\n[%s/%s · %din/%dout · %dms]\n",
        r.Provider, r.Model,
        r.Usage.InputTokens, r.Usage.OutputTokens, r.ElapsedMS,
    )
}
```

Two things worth noting in this example:

- **`conversation_renamed` arrives _after_ `response`.** The auto-titler runs in the background once the reply has been sent, so this loop returns before the title lands. A real client keeps reading and handles the rename whenever it comes.
- **The Recv / Send split.** A real implementation will probably run `Recv` on a dedicated goroutine, push every decoded message onto a typed channel, and let the UI layer pull from the channel. The synchronous loop above is fine for examples but doesn't compose well with a TUI / GUI event loop.

---

## 3. Slash-command mapping

The server has no concept of slash commands. The CLI shipped with Sycamore parses `/info` etc. client-side and translates them to the typed messages below. Each new Go client builds its own slash vocabulary; the conventional mapping (so operators have a consistent experience across clients) is:

| Operator types          | Client sends                                                           |
| ----------------------- | ---------------------------------------------------------------------- |
| `/info`                 | `{"type":"info"}`                                                      |
| `/new`                  | `{"type":"new","conversation_id":"<id>"}`                              |
| `/park`                 | `{"type":"park","conversation_id":"<id>"}`                             |
| `/dream`                | `{"type":"dream"}`                                                     |
| `/models`               | `{"type":"models"}`                                                    |
| `/model`                | `{"type":"show_model"}` _(no args = show)_                             |
| `/model <alias>`        | `{"type":"set_model","model":"<alias>"}`                               |
| `/model <prov>/<model>` | `{"type":"set_model","model":"<prov>/<model>"}` _(direct target form)_ |
| `/rename`               | `{"type":"rename","conversation_id":"<id>"}` _(re-runs auto-titler)_   |
| `/rename <title>`       | `{"type":"rename","conversation_id":"<id>","title":"<title>"}`         |
| `/capture`              | `{"type":"capture","action":"status"}`                                 |
| `/capture on`           | `{"type":"capture","action":"on"}`                                     |
| `/capture off`          | `{"type":"capture","action":"off"}`                                    |
| `/capture flush`        | `{"type":"capture","action":"flush"}`                                  |
| `/help`                 | _(client-side only, print available commands)_                         |
| `/quit`, `/exit`, `/q`  | _(client-side only, close the socket)_                                 |

For commands that need a current `conversation_id`, the client tracks the value last seen in `welcome` / `new_conversation` and includes it on outgoing messages where the field is optional (e.g. `set_model.conversation_id`). `rename` needs it: without one the daemon replies `"No conversation selected"`.

`park` is one to always send explicitly. If you omit `conversation_id` the server falls back to the most recently updated socket conversation, which is not the thread the operator is looking at once your client offers a switcher. Send the id you are displaying.

`park` replies with `conversation_parked`, and emits `finalizing` first when there is something to drain (see [§4](#4-long-running-chat-what-to-render-while-you-wait)). A `parked: false` reply means there was nothing above the memory watermark, which is a successful no-op. A drain that was attempted and failed comes back as `error`, so don't collapse the two: telling an operator "nothing to do" when the fold actually failed is the one outcome worth guarding against.

```json
{
  "type": "conversation_parked",
  "conversation_id": "…",
  "conversation_title": "WordPress Weekly",
  "parked": true,
  "turns_parked": 7
}
```

`finalize` has no conventional slash command; it's for a conversation list's "Delete" action. Always send `conversation_id` (it's required), and `"memory":"discard"` when the operator has chosen to keep the conversation's recent turns out of memory. A fold failure comes back as `error` with the conversation left open, the same rule as `park`.

```json
{ "type": "finalize", "conversation_id": "…", "memory": "discard" }
```

A minimal slash parser:

```go
// currentConversationID is the id the client is showing (see §5).
func parseSlashCommand(line, currentConversationID string) (core.ClientMessage, bool) {
    if !strings.HasPrefix(line, "/") {
        return core.ClientMessage{}, false
    }
    parts := strings.Fields(line[1:])
    if len(parts) == 0 {
        return core.ClientMessage{}, false
    }
    cmd, args := parts[0], parts[1:]

    switch strings.ToLower(cmd) {
    case "info":
        return core.ClientMessage{Type: "info"}, true
    case "new":
        return core.ClientMessage{Type: "new", ConversationID: currentConversationID}, true
    case "park":
        return core.ClientMessage{Type: "park", ConversationID: currentConversationID}, true
    case "dream":
        return core.ClientMessage{Type: "dream"}, true
    case "models":
        return core.ClientMessage{Type: "models"}, true
    case "model":
        if len(args) == 0 {
            return core.ClientMessage{Type: "show_model"}, true
        }
        return core.ClientMessage{Type: "set_model", Model: strings.Join(args, " ")}, true
    case "rename":
        return core.ClientMessage{
            Type:           "rename",
            ConversationID: currentConversationID,
            Title:          strings.Join(args, " "),
        }, true
    case "capture":
        action := "status"
        if len(args) > 0 {
            action = strings.ToLower(args[0])
        }
        return core.ClientMessage{Type: "capture", Action: action}, true
    }
    return core.ClientMessage{}, false
}
```

`/help` and `/quit` deliberately don't appear. Those are pure UI concerns the client handles itself.

---

## 4. Long-running chat: what to render while you wait

A `chat` round-trip can take 30+ seconds when the agent calls several tools. The daemon does not stream. There is no token-by-token feed. Practical strategies:

- **Spinner / indeterminate progress.** The simplest answer. Start it when you send `chat`, stop it when `response` arrives.
- **Ping during the wait.** Send `ping` every 5 seconds while waiting; if `pong` doesn't arrive, the connection is wedged. Treat as disconnected.
- **Watch for side-channel messages.** `conversation_renamed` (auto-titler), `finalizing` (when `new`, `park` or a folding `finalize` starts a fold, and only when there is something to drain; after `new` it arrives once `new_conversation` is in). Neither blocks the wait, but render them when they arrive. Keep the `finalizing` wording neutral about which conversation is being folded: `new` drains the one you are leaving, `park` drains the one you are keeping.
- **Ask for progress.** Set `Progress: true` on the `chat` and the daemon sends a [`progress`](./server-messages.md#progress) message for the model's narration between tool calls and for each tool start and end. Only offer this when `welcome.agent.capabilities` includes `progress`.
- **No partial answer.** Without `progress` you see nothing until the end. Either way, when the response lands, the entire `content` array (all tool round-trips included) lands at once.

The CLI shows a simple animated dot pattern with no message and prints the full response when it arrives. Anything more is gravy.

---

## 5. Maintaining current conversation state

The client tracks two pieces of state:

- `principalID`: set from `welcome.principal_id`. Doesn't change for the lifetime of the connection.
- `conversationID`: set from `welcome.conversation_id` initially, then updated by `new_conversation.conversation_id` and by `response.conversation_id`.

Update on `response` because the daemon may auto-create a conversation on the first `chat` (if `welcome.conversation_id` was null). The `response.conversation_id` is then the new one to track.

A client that shows the conversation's locale (daemon lists the `locale` capability) tracks it the same way: from `welcome`, then `new_conversation`, then the `history_page` it fetches when switching. A conversation auto-created by the first `chat` uses the inherited default, which is what `welcome` already sent.

```go
type Session struct {
    PrincipalID    string
    ConversationID string  // empty when there is no active conversation
}

func (s *Session) Handle(kind string, raw json.RawMessage) {
    switch kind {
    case "welcome":
        var w core.Welcome
        _ = json.Unmarshal(raw, &w)
        s.PrincipalID = w.PrincipalID
        if w.ConversationID != nil {
            s.ConversationID = *w.ConversationID
        }
    case "new_conversation":
        var nc core.NewConversation
        _ = json.Unmarshal(raw, &nc)
        s.ConversationID = nc.ConversationID
    case "response":
        var r core.Response
        _ = json.Unmarshal(raw, &r)
        s.ConversationID = r.ConversationID
    }
}
```

When sending `set_model` / `show_model` / `rename`, populate `conversation_id` from `s.ConversationID` so the client is explicit about which conversation it's acting on:

```go
client.Send(core.ClientMessage{
    Type:           "set_model",
    Model:          "sonnet",
    ConversationID: s.ConversationID,
})
```

---

## 6. Capture toggle UX

`/capture on` doesn't capture retroactively. Only turns dispatched _after_ the toggle land in `directory`. Make this clear in the UI; operators are sometimes surprised. A reasonable status-bar widget:

```
capture: ON (12 files)  →  /home/sycamore/.sycamore/captures
```

The `directory` is on the daemon host, not the client host. Display the path; do not try to read the files yourself unless the operator has filesystem access (e.g. client and daemon on the same host).

```go
client.Send(core.ClientMessage{Type: "capture", Action: "on"})

kind, raw, _ := client.Recv()
if kind == "capture_status" {
    var cs core.CaptureStatus
    _ = json.Unmarshal(raw, &cs)
    fmt.Printf("capture: %s (%d files) → %s\n",
        map[bool]string{true: "ON", false: "off"}[cs.Enabled],
        cs.FileCount, cs.Directory)
}
```

---

## 7. Reconnect after disconnect

Disconnects happen: daemon restart, SSH-forwarded socket dropping, operator running `systemctl restart sycamore`. There is no resumption mechanism; the client simply reconnects.

```go
func (c *ConnectionManager) run(ctx context.Context) {
    backoff := time.Second
    for {
        client, err := core.Connect(c.socketPath)
        if err != nil {
            log.Printf("dial failed: %v; retry in %s", err, backoff)
            select {
            case <-time.After(backoff):
                if backoff < 30*time.Second {
                    backoff *= 2
                }
                continue
            case <-ctx.Done():
                return
            }
        }
        backoff = time.Second

        if err := c.runSession(ctx, client); err != nil {
            log.Printf("session ended: %v", err)
        }
        client.Close()
    }
}
```

After reconnect:

- A fresh `welcome` arrives. The `conversation_id` it carries is the daemon's authoritative state. Adopt it. The client's previously-tracked `conversation_id` may be stale (e.g. another client created a new conversation while you were disconnected).
- Any in-flight `chat` from before the disconnect is **lost**. The daemon doesn't replay. The user's turn might or might not have been committed depending on where it was in the dispatch chain. If your UI was "waiting for response," surface that the wait was abandoned and prompt for what to do next.
- Capture state is reset (per-connection).

---

## 8. Common errors and how to recognise them

There are no error codes. Substring matching is the only option. The daemon's English messages are stable enough that this works in practice, but treat the mapping as best-effort.

| Substring                                 | Likely cause                                                 | UX hint                                                |
| ----------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------ |
| `Invalid JSON`                            | Client bug: malformed line on the wire                       | This is your fault. Log it.                            |
| `Unknown message type`                    | Client bug: unrecognised `type` value                        | Same.                                                  |
| `Message is empty`                        | Operator sent an empty `chat`                                | UI guard: don't send empty input.                      |
| `Conversation not found`                  | Stale `conversation_id`, or one belonging to another contact | Re-fetch conversation state. Daemon may have moved on. |
| `No conversation selected`                | `rename` without `conversation_id`                           | Same.                                                  |
| `finalize needs a conversation_id`        | Client bug: `finalize` without `conversation_id`             | Always send the id.                                    |
| `No conversation available`               | `history` with no id, and no socket conversation yet         | Show an empty conversation.                            |
| `No active conversation to set model on.` | Principal has no active conversation                         | Send `new` first, then retry.                          |
| `Unknown model or alias: "…"`             | Operator-typed alias doesn't exist                           | Suggest `/models` to list.                             |
| `Provider "…" is not configured.`         | Direct `provider/model` target with an unknown provider      | Same.                                                  |
| `Unknown capture action: "…"`             | Client bug: action other than on/off/flush/status            | Same.                                                  |
| `Connection rejected: …`                  | Production auth failure, followed by socket close            | Display verbatim and offer reconnect / give up.        |
| `The inner monologue is read-only`        | A write (`chat`, `park`, `rename`, …) into a monologue       | Show the monologue as read-only; disable input.        |
| `Not authenticated`                       | Client sent a message before `welcome` arrived               | Wait for `welcome` before sending.                     |

Anything else from `error.message` is a dispatch failure. Display verbatim; operators have seen them.

---

## 9. The image data path

An `image` block carries base64-encoded bytes in its `data` field. You'll mostly meet them in `history_page` user records (images attached to a chat message); the wire format also admits them at the top level of `response.content`. Decode to render:

```go
raw, err := base64.StdEncoding.DecodeString(block.Data)
if err != nil {
    log.Printf("malformed image bytes: %v", err)
    return
}
// raw is now the original image bytes — write to disk, decode for
// the GUI's image widget, etc.
```

GUI clients display inline. TUI clients typically render a placeholder `[image: image/png, 142 KB]` and offer "save to file" / "open in viewer". Terminal image protocols (`kitty`, `iTerm2` inline images) exist but are non-portable; pick your battles.

Image bytes can be large (multi-MB after base64 expansion). Two real implications:

- **Buffer sizing.** Make sure `bufio.Scanner.Buffer` allows it. The default 64 KB will reject any meaningful image. The biggest single line is an `attachment_data`, which carries a whole file in base64: 4/3 of `welcome.agent.attachments.max_bytes` (10 MiB by default, so about 13.4 MiB; at most 64 MiB, about 86 MiB). The hello-world example sets a 96 MiB cap, which covers the largest allowed. An 8 MiB cap fails on a default-sized attachment with `bufio.ErrTooLong`.
- **Latency on large lines.** A message that carries 5 MB of image is going to land slower than a text-only one. The daemon writes the whole thing as one line; expect a noticeable delay before the whole line has arrived, especially over forwarded sockets.

---

## 10. Testing without a real daemon

The protocol is regular enough to fake. Two patterns work well:

**For unit tests of the core package:** use `net.Pipe()` to get an in-memory `net.Conn`, then drive the "server" side from the test by writing canned JSON lines.

```go
func TestRecvWelcome(t *testing.T) {
    serverConn, clientConn := net.Pipe()
    defer clientConn.Close()

    go func() {
        defer serverConn.Close()
        serverConn.Write([]byte(`{"type":"welcome","principal":"Test","principal_id":"01H...","conversation_id":null,"conversation_title":null}` + "\n"))
    }()

    client := &Client{conn: clientConn, scanner: bufio.NewScanner(clientConn)}
    kind, raw, err := client.Recv()
    if err != nil { t.Fatal(err) }
    if kind != "welcome" { t.Fatalf("expected welcome, got %s", kind) }
    var w Welcome
    _ = json.Unmarshal(raw, &w)
    if w.Principal != "Test" { t.Fatalf("bad principal: %s", w.Principal) }
}
```

**For integration tests of an end-to-end client behaviour:** spawn a small Go server on a temporary Unix socket and have it speak a hand-crafted script of messages. The TUI / GUI driver can then connect to it and the test asserts on the rendered output.

Production Sycamore daemons are heavy (Node, SQLite, providers); don't try to embed one in the client test suite. The protocol is well-defined enough that a hand-rolled mock covers the cases that matter.
