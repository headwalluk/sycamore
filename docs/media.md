# Media (images)

Sycamore can bring images into the agent's context in three ways. The agent can look at an image file itself with `file_read`. A helper can return one. And when the operator pastes an image path into chat, Sycamore can attach it to the message, which is off by default. Every path runs through the same canonical content-block pipeline, so what the agent sees is the same whichever way the bytes arrived.

This guide covers the operator-facing pieces: configuration, what happens on each path, and the troubleshooting noise you'll hit if you skip a step.

## The three paths

| Path        | How the agent gets the image                                                              | Operator-facing setting                     |
| ----------- | ----------------------------------------------------------------------------------------- | ------------------------------------------- |
| `file_read` | Agent calls `file_read` on an image file; the tool scales it and returns it as an image.  | None. Same reach as reading any other file. |
| Helper      | A helper run through `shell_exec` prints the `_sycamore_content` envelope on stdout.      | None. The helper decides.                   |
| Chat-attach | Operator pastes an absolute path into the chat message; Sycamore attaches it to the turn. | `[gateways.chat].inbound_media_paths`       |

Sycamore doesn't send images anywhere itself. An agent that needs to publish one (to WordPress, say) uses a helper that does it.

## Limits

- **Image types**: `image/jpeg`, `image/png`, `image/webp`, `image/gif` only. Anything else is refused at the boundary with a structured error code, never silently sent or rendered.
- **`file_read` and chat-attach**: scaled to 2000px on the longest edge before the bytes enter LLM context. The file on disk is untouched.
- **Helpers**: send whatever they print. Scaling is up to the helper.
- **No video, no audio, no documents in v1.** Those land in later milestones if and when operator workflows demand them.

## Capability gating

Sycamore checks the model before `file_read` or chat-attach send it an image. If the model is text-only, you'll see one of:

- **From chat-attach**: a refusal in your chat client (`"You attached an image but the current model (\`<alias>\`) is text-only. Switch with /model <alias> and resend."`). The trigger isn't enqueued; the request never reaches the provider.
- **From `file_read`**: a `VISION_REQUIRED` error in the agent's tool-result, naming the image type and size. The agent is told it hasn't seen the picture, so it should say so rather than describe it.
- **From a helper**: nothing checks. The image goes to the provider as it is, and a text-only model may reject the request. Use image-returning helpers on a vision-capable model.

Switch with `/model sonnet` (or your operator's vision-capable alias) and resend, or point the built-in `[aliases.chat]` alias at a vision-capable model if you want vision in chat by default.

## `file_read` (agent-initiated)

When the agent reads a file and libmagic says it's a JPEG, PNG, WebP or GIF, `file_read` returns the picture instead of refusing it as binary. The agent gets a short metadata block (path, type, original size, bytes sent) followed by the image itself. The extension isn't trusted: a text file called `chart.png` still reads as text.

There's no allowlist. `file_read` can already read any file the Sycamore user can, and an image is just another file. This is the path to use when the image is already on disk, for example in a project under `~/Projects/`, and nobody needs to paste its path into chat.

`start_line`, `end_line` and `max_bytes` don't apply to images. Other binary files (PDFs, spreadsheets, archives) still fail with `BINARY_FILE`.

## Helpers (the stdout envelope)

A helper returns images by printing exactly one JSON object on stdout:

```json
{
  "_sycamore_content": [
    { "type": "text", "text": "Rendered chart for March" },
    { "type": "image", "media_type": "image/png", "data": "<base64>" }
  ]
}
```

`shell_exec` hands the array to the model as the tool result. An MCP tool that returns an image block goes the same way. Before v0.63.0 the tool loop dropped tool-result images and the model only saw the text, so a helper that "worked" on an older version may never have shown the model its picture. The object must have that one key, and every entry must be a complete `text` or `image` block. Anything else (plain text, other JSON, a malformed block) falls back to ordinary text output, so helpers that don't use the envelope are unaffected. The helper does its own MIME detection (`file --mime-type --brief`), base64 encoding and, if it wants, scaling with `convert`.

## Chat-attach (pasted paths)

The operator pastes an absolute path into a chat message (from any chat-socket client) and Sycamore auto-detects, validates, scales, and attaches the image as an `ImageBlock` on the user turn.

### Enabling

Add the allowlist to `sycamore.toml`:

```toml
[gateways.chat]
inbound_media_paths = ["~/Pictures/", "~/Documents/", "~/Projects/"]
```

Restart the daemon. The allowlist is read once, at startup.

### How a request gets through

1. **Path detection**: the chat socket scans the inbound text for absolute paths (or paths starting `~/`) ending in `.jpe?g` / `.png` / `.webp` / `.gif` (case-insensitive). Relative paths, paths with spaces and paths without an image extension are ignored. They stay in the text body.
2. **Allowlist check**: each detected path must start with one of the `inbound_media_paths` prefixes. `~` is expanded. Suffix-collision is defended (`~/Picturesx/foo.png` does not match `~/Pictures/`).
3. **Filesystem check**: file must exist and be a regular file. Symlinks are followed.
4. **MIME check via libmagic**: the filename extension is never trusted on its own. A file named `screenshot.png` whose actual content is text is refused with `not_an_image`.
5. **Scale + base64**: the image is scaled to 2000px max edge via ImageMagick, base64-encoded, and attached as an `ImageBlock` on the human trigger. The operator's original path string stays in the message text, useful when the agent wants to refer back to "the image at `~/Pictures/logo-v3.png`".
6. **Capability gate**: refuses with the operator-facing message if the resolved model is text-only.

### Escape hatches

- **`["/"]`**: accept any path the Sycamore user can read. Useful when developing helpers, less useful in production.
- **`[]` (empty array) or omitted entirely**: disables the feature. Pasted paths become plain text. This is the default.

### Where rejections show up

Rejected paths (allowlist miss, file missing, wrong mime, scaling fails) are logged at `debug` level in the daemon log but **don't surface to the operator** in v1. The log line only counts the rejections; it doesn't name the path or the reason. If you paste a path and the image doesn't show up in the response, set `[log].level = "debug"` and check `journalctl --user -u sycamore --since "1 minute ago"` for a `rejected` count, then check the path against the steps above.

## Troubleshooting

**I pasted a path in chat and nothing happened.**
The path is being treated as plain text. Either `inbound_media_paths` is empty / unset, or the path doesn't match an allowlist prefix, or the file failed a check (missing, wrong mime). With `[log].level = "debug"`, `journalctl --user -u sycamore --since "1 minute ago"` shows a count of rejected paths (but not which check failed). You don't need chat-attach for the agent to see an image, though: ask it to look at the file and it will use `file_read`.

**"You attached an image but the current model is text-only."**
You're running on a model alias that doesn't include image modality. Switch with `/model <vision-capable-alias>` and resend, or point the `[aliases.chat]` alias at a vision-capable model to make it the chat default. Most current Claude Sonnet/Opus models are `text+image`; check the `[aliases.*]` blocks in your TOML for what you have configured.

**The agent described an image it couldn't have seen.**
Check the tool result. A `VISION_REQUIRED` error from `file_read` means the model is text-only and saw nothing; the tool's safety guidance tells the agent not to guess, but say so if it does.

**My helper's image arrives as a wall of JSON.**
The envelope didn't validate, so `shell_exec` treated stdout as text. Check that stdout holds only the one JSON object (no log lines before or after it), that its only key is `_sycamore_content`, and that every image block has `media_type` and `data`.

## Next reads

- [`configuration-reference.md`](./configuration-reference.md): full TOML reference, including the `[gateways.chat]` block.
