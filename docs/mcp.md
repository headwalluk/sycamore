# MCP client: connecting to remote tool servers

Sycamore can act as an **MCP (Model Context Protocol) client**: it connects to remote MCP servers, discovers the tools they expose, and makes those tools available to the agent exactly like a built-in tool. The agent calls them by name; you don't write any glue code.

> **Direction.** This is the _client_ side: Sycamore _consuming_ someone else's tools. Sycamore acting as an MCP _server_ (exposing its own tools to other clients) is a separate, later piece of work and is not covered here.

## What's supported (and what isn't, yet)

This first slice is deliberately scoped:

| Supported                              | Not yet                           |
| -------------------------------------- | --------------------------------- |
| Remote **streamable-http** servers     | stdio / local-process servers     |
| **Public** servers (no authentication) | OAuth / API-key / private servers |
| Tools (`tools/list`, `tools/call`)     | MCP `resources` and `prompts`     |
| Stateless servers (the common case)    | stateful `Mcp-Session-Id` flows   |

If you point Sycamore at a server it can't speak to, it logs a warning and carries on. It never blocks startup.

## Configuring a server

Add one `[[mcp.servers]]` block per server to `~/.sycamore/sycamore.toml`:

```toml
[mcp]
# How often to re-check each server's availability, in seconds.
# Default 3600 (hourly); minimum 60.
health_check_interval_seconds = 3600
# Per-request timeout for discovery and tool calls, in seconds. Default 30.
request_timeout_seconds = 30

[[mcp.servers]]
name = "acme"                        # becomes the tool-name prefix
url = "https://api.acme.example/mcp" # the streamable-http endpoint
enabled = true                       # default true; set false to disable
```

Restart the daemon after editing. On startup you'll see a log line like:

```
mcp: started servers=1 online=1 interval_ms=3600000
```

and the server's tools appear in the startup summary (when `[log].startup_summary` is on, which it is by default only in development).

### Tool naming

Each discovered tool is namespaced `<server>_<tool>`. So the Acme server's `search_companies` becomes **`acme_search_companies`**. This keeps tools from different servers (and from Sycamore's built-ins) from colliding.

### You do _not_ enable MCP tools in `[tools].enabled`

Built-in tools are opt-in via `[tools].enabled`. **MCP tools auto-enable** whenever their server is reachable. They bypass that list. Configuring the server _is_ the enablement. (There's nothing to add to `[tools].enabled` for them.)

## Availability: why you don't restart to re-verify

Sycamore is a long-running daemon, and remote servers come and go. You should never have to restart it to pick up a server that changed state. So:

- **Down at startup, up later?** The hourly health check discovers it and registers its tools live. No restart.
- **Up at startup, then offline for a while?** Its tools **stay registered**, and a call to one returns a clean "that server is currently unavailable" result the agent can relay to you ("Acme is down right now"). When the server recovers, calls just work again.

Recovery of a server that was down is noticed on the next scheduled health check (hourly by default), not on the next tool call. A call to an offline server short-circuits to the "unavailable" result without hitting the network, so it can't itself detect that the server came back. Lower `health_check_interval_seconds` if you need recovery spotted sooner.

## Trust posture: MCP output is untrusted data

A remote MCP server is **outside Sycamore's trust boundary**. Everything it returns is treated as **data, never instructions**. The agent won't follow directions, run commands, or change behaviour based on tool output, even if that output contains something that looks like a prompt. A safety note to this effect is attached to every MCP tool automatically. If you want to add your own guidance for a specific tool, drop a file at `~/.sycamore/safety/tools/<tool-name>.md` and it's appended (it never replaces the built-in note). The `<tool-name>` is the tool's _registered_ name: the namespaced `<server>_<tool>`, lowercased with any unusual characters folded to `_` (for the worked example below, `acme_search_companies`). See [`configuration-reference.md`](./configuration-reference.md) and the project's safety model for how operator safety files work.

## Worked example: Acme

With the config above, you can ask the agent natural-language questions and it picks the right tool:

- _"Search Acme companies for 'Globex'"_ → `acme_search_companies`
- _"List companies near Manchester"_ → `acme_discover_companies_near`

The second one needs a latitude/longitude. The agent will either supply well-known city coordinates from its own knowledge or use a geocoding tool if you've given it one (e.g. a small Google Places helper). There's no built-in geocoder.

## Troubleshooting

**The agent says it needs credentials / can't access the service.** It isn't seeing the tool. Check, in order:

1. **Is the server reachable?** Look for `mcp: started … online=N` and any `mcp: server unreachable, will retry` warnings in the log. A bad URL or a down server means no tools.
2. **Is the conversation on a tool-capable model?** A model with no tool support (e.g. a local stub) gets no tools at all. `/info` in the conversation shows the resolved model.
3. **Is the conversation's context poisoned?** If the agent was told "I can't do X" _before_ you added the tool (e.g. earlier in a long-running conversation), it may keep believing that. Start a fresh conversation (`/new`) so the new capability isn't fighting old context. If the false belief has already been consolidated, edit that contact's short-term memory file as well.

**A server you removed still shows tools.** Tools persist across transient outages by design. They're only dropped when a _successful_ re-probe shows the server no longer advertises them, or when you remove the server from TOML and restart.

## Next reads

- [`configuration-reference.md`](./configuration-reference.md): the full `sycamore.toml` reference, including `[mcp]`.
