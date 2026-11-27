---
title: Chat-socket protocol reference
summary: The Sycamore chat-socket protocol for client authors: transport and framing, the full set of client and server messages, and a Go cookbook. Self-contained; a client author shouldn't need the daemon source. The sycamore-client Go TUI is built against this set.
updated: 2026-11-27
---

# Chat-socket protocol: table of contents

The wire protocol a client speaks to the Sycamore daemon over its Unix socket.
Self-contained and current. The `sycamore-client` Go TUI is built against it.
Read these in order:

1. **[overview.md](./overview.md)**: transport, socket-path discovery, framing,
   authentication (including over SSH), connection lifecycle, the error model,
   and protocol versioning and capabilities. Start here.
2. **[client-messages.md](./client-messages.md)**: every message a client can
   send, with JSON schemas and examples.
3. **[server-messages.md](./server-messages.md)**: every message the daemon can
   emit, with JSON schemas and examples.
4. **[go-cookbook.md](./go-cookbook.md)**: Go worked examples: type bindings,
   hello-world connect-and-chat, slash-command mapping, capture, reconnect, image
   handling, and testing without a daemon.
5. **[form-field-checks.json](./form-field-checks.json)**: shared test cases for
   the checks a form's values get, with the daemon's exact messages. The
   daemon's tests run them; a client that checks as the person types can too.
