---
title: Configuration reference (sycamore.toml)
summary: The complete operator-facing guide to sycamore.toml: what each section is for, when you'd change it, and the gotchas. Exact defaults live in the shipped templates/sycamore-sample.toml, which seeds your sycamore.toml on first start; this explains them.
updated: 2026-12-17
---

# Configuration reference: `sycamore.toml`

Everything an operator configures about a Sycamore node lives in one file:
`~/.sycamore/sycamore.toml`. HTTP binding, which LLM provider and models to
use, which tools the agent may call, memory tuning, backups, secrets. All of
it. This page is the map.

It is the **explanatory** companion to the shipped template,
`templates/sycamore-sample.toml` in the Sycamore package, which is itself a
complete, commented reference with **every key and its exact default**. On
first start (or `sycamore init`) Sycamore copies the template to
`~/.sycamore/sycamore.toml` with mode `0600`, if there isn't one already. It
never overwrites your file, so after an upgrade, run `sycamore doctor`: it lists
the settings added in recent versions that you haven't set, and any in your file
that are misspelt, retired or do nothing (see [doctor.md](./doctor.md)). When you want the
canonical default for a value, read the template. Every value shown there is
the default. When you want to understand _what a section is for, when you'd
touch it, and what bites people_, read this.

> **The template is the source of truth for defaults.** This document
> deliberately does **not** restate every default. That would be a second copy
> destined to drift. Where a default is load-bearing to a decision (a port, a
> token budget, an on/off switch) it's named here; for the exhaustive list,
> the template and the typed schema in `src/config/toml.ts` are authoritative.

---

## How configuration works

A few rules hold across every section. They're worth internalising once.

**One file, one owner.** `sycamore.toml` belongs to the operator. It is the
single source of truth for operator-facing config; no Sycamore code reads
`process.env` for its own settings. `process.env` is reserved for OS / Node
conventions only (`HOME`, `LANG`, `XDG_*`, `PATH`, `TERM`, …). If a setting
isn't in this file, it isn't configurable, by design.

**The 0600 permission gate.** The file must be mode `0600` (or read-only
`0400`). Sycamore **refuses to start** otherwise. It holds provider API keys
and the secrets passphrase, so a world-readable config is treated as a hard
error, not a warning. If startup complains, fix the mode:

```bash
chmod 600 ~/.sycamore/sycamore.toml
```

**Everything is optional except a provider. Defaults are sensible.** A file
with nothing but a provider key (`[providers.anthropic] api_key`) boots a working
node: the built-in model aliases, SQLite, the chat socket, and the HTTP listener
off. With no provider at all it stops at startup, because the built-in aliases
point at Anthropic models. It enables **no tools** beyond the always-on ones, so
you'll want a `[tools] enabled` list. You uncomment and set only what you want
to change. In the template, _every value shown is its default_. Copying a line
verbatim changes nothing. The exceptions are `[backup] dir`, which the template
sets on purpose, and the commented examples of settings with no default (such as
`[memory.consolidation] threshold_pct = 40`).

**Misconfiguration fails loudly, mostly.** A value of the wrong type, a number
out of range, an alias pointing at a provider that isn't configured: these
throw **at startup**, with a message naming the problem. Sycamore would rather
refuse to boot than run on a config it can't make sense of. A few settings are
still checked less strictly and fall back to their default when given the wrong
type (`[chat] auto_title_after_turns` and `auto_title_model`,
`[memory.compression] enabled` and `model_alias`, `[memory] strategy`, and an
alias's `temperature`, `top_p` and `max_tokens`), so `sycamore doctor` is worth
running after an edit. An alias whose provider is configured but unreachable is
a warning, not a failure.

**Editing safely.** Edit the file, then restart the daemon
(`systemctl --user restart sycamore`). There's no live reload. Config is read
once at boot. Keep a backup before large edits. The file holds real secrets, so
it's not in version control.

---

## Section map

| Section                                   | What it configures                            | Jump                                                                    |
| ----------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------- |
| `[agent]`                                 | Locale / regional defaults                    | [Identity & locale](#identity--locale)                                  |
| `[profile]`                               | How the agent presents itself to chat clients | [Identity & locale](#identity--locale)                                  |
| `[aliases]`, `[providers.*]`              | Which LLMs to use, and how to name them       | [Models, aliases & providers](#models-aliases--providers)               |
| `[tools]`, `[tools.*]`                    | Which tools the agent may call                | [Tools](#tools)                                                         |
| `[memory.*]`, `[vault]`, `[housekeeping]` | Memory tiers, versioning, tidy passes         | [Memory & housekeeping](#memory--housekeeping)                          |
| `[backup]`                                | The mirror and snapshot backups               | [Backup](#backup)                                                       |
| `[hub]`, `[components]`                   | Sharing helpers through sycamore-hub          | [Hub & components](#hub--components)                                    |
| `[uploads]`                               | Files sent from the web UI                    | [Uploads](#uploads)                                                     |
| `[attachments]`                           | Files the agent sends in chat                 | [Attachments](#attachments)                                             |
| `[directories]`, `[scheduler]`            | Where things live; how programs are scheduled | [Directories, projects & scheduling](#directories-projects--scheduling) |
| `[gateways.chat]`                         | The chat socket's image auto-attach           | [Gateways](#gateways)                                                   |
| `[mcp]`, `[[mcp.servers]]`                | Remote MCP tool servers                       | [MCP servers](#mcp-servers)                                             |
| `[activity]`, `[activity.mqtt]`           | Outbound busy/idle telemetry                  | [Activity signals](#activity-signals)                                   |
| `[secrets]`                               | Agent-level encrypted credential store        | [Secrets](#secrets)                                                     |
| `[forms]`                                 | Input forms the agent opens in chat           | [Forms](#forms)                                                         |
| `[context_toc]`                           | Directory-index context blocks                | [Context TOC blocks](#context-toc-blocks)                               |
| `[monologue]`                             | The inner monologue and `note_to_self`        | [Inner monologue](#inner-monologue)                                     |
| `[daydream]`                              | Running programs when the agent is idle       | [Daydreams](#daydreams)                                                 |
| `[capture]`                               | Request/response debugging dumps              | [Capture (debugging)](#capture-debugging)                               |
| `[http]`, `[database]`, `[log]`, `[chat]` | Server plumbing                               | [Server plumbing](#server-plumbing)                                     |

---

## Identity & locale

### `[agent]`

```toml
[agent]
locale = "en-GB"
```

`locale` is a BCP-47 tag (`en-GB`, `de-DE`, `ja-JP`, …) that sets the agent's
regional defaults. It feeds `web_fetch`'s `Accept-Language`, `web_search`'s
region/language, user-facing date formatting, and a one-line hint in the system
prompt so the model knows where it's operating.

**When to set it:** if your node isn't in a `en-GB` context and you want
searches, fetched pages, and dates to reflect your locale. **Resolution
order** when unset: the host OS `LANG` env var, then `en-GB`. Most operators on
a correctly-localised host can leave it unset.

### `[profile]`

```toml
[profile]
display_name = "Zee"
tagline = "Headwall operations and accounts"
accent_color = "#2E7D32"
avatar = "avatar.png"
```

How the agent presents itself to chat-socket clients such as the TUI and
sycamore-web: the name, one-line description, colour and picture they show in
an agent switcher. Every field is optional, and a client falls back to the
agent's POSIX user name when `display_name` isn't set.

Everything here is sent to **every** person who connects, so keep it to
presentation. The agent can't change any of it; only you can, here. It's read
at startup, so a change needs a restart.

- `display_name`: at most 64 characters, one line.
- `tagline`: at most 120 characters, one line. Clients show it as a subtitle
  or tooltip.
- `accent_color`: exactly `#` and six hex digits. No colour names.
- `avatar`: a path to the image. Absolute, `~/…`, or relative to
  `~/.sycamore/`, so `"avatar.png"` means `~/.sycamore/avatar.png`. It must be
  a **square PNG, JPEG or WebP**, between 64 and 1024 pixels (256 × 256 is a
  good size), and no bigger than 256 KB. SVG isn't accepted.

**The daemon refuses to start** if any of these is wrong, including an avatar
file that's missing or the wrong shape, and the error says which. Unknown keys
in `[profile]` are refused too, so a typo can't quietly drop a field.

---

## Models, aliases & providers

This is the section you'll touch first on any new node: it's how the agent gets
an LLM to think with. Three pieces interlock: **providers** (the API
credentials), **aliases** (friendly names that map to a `provider/model`), and
the **flows** that ask for an alias by name.

### Providers: the credentials

Each hosted provider is just an API key:

```toml
[providers.anthropic]
api_key = "sk-ant-..."

[providers.openrouter]
api_key = "sk-or-..."
```

Anthropic is the reference provider (the richest path: prompt caching, image
blocks). OpenRouter is supported as an adapter. A **LAN-hosted local model**
(Ollama and compatible runtimes) is declared as its own provider section
instead, carrying a `base_url` rather than a key:

```toml
# "myollamahost" here is just an example name YOU choose, name it after
# the LAN host running the model. "anthropic" and "openrouter" are reserved:
# a section with those names and a base_url isn't read as a local provider.
[providers.myollamahost]
base_url = "http://myollamahost.local:11434"   # ollama-native; we append /api/chat
# protocol = "ollama-native"                   # only mode supported today
# api_key = "sk-local-..."                      # only if behind an auth proxy
```

The section name you choose (`myollamahost` above) becomes the provider half of
the `provider/model` pair an alias points at, e.g.
`myollamahost/llama3.2:3b`. It's an arbitrary label, not a keyword: pick it to
**match the LAN hostname** of the box, because that's what makes log output and
`sycamore model list` legible. Name it after the host, not the model (one box can
serve several models, and the alias decides which). For a bank of identical
boxes, suffix with letters (`myollamahost-a`, `myollamahost-b`). See the local-provider
naming convention in the template.

**Per-model overrides.** If a provider doesn't report a model's context window
or input types, or gets them wrong, set them yourself:

```toml
[providers.myollamahost.models."llama3.2:3b"]
context_tokens = 32768   # a positive whole number
modalities = "text"      # or "text+image", "text+audio", "text+image+audio"
```

This works for the hosted providers too (`[providers.anthropic.models."<id>"]`).
A bad value stops startup.

### Aliases: friendly names for models

A flow never names a raw model. It asks for an **alias**. An alias is either a
bare `provider/model` string, or a table that also carries per-request
parameters:

```toml
[aliases]
default = "chat"                          # indirection: default → chat
fast = "anthropic/claude-haiku-5-5"

[aliases.chat]                            # table form: model + parameters
model = "anthropic/claude-sonnet-4-6"
temperature = 0.4

[aliases.code]
model = "anthropic/claude-sonnet-4-6"
max_tokens = 16384
```

Aliases can point at other aliases (`default → chat → anthropic/…`). Sycamore
follows the chain (up to 10 hops) and merges the parameters along the way.
Where two aliases in a chain set the same parameter, the one **further down**
the chain wins. So if `[aliases.careful]` has `model = "chat"` and
`temperature = 0.0`, it still runs at `chat`'s `0.4`. Give `careful` its own
`provider/model` instead. The `provider` is everything before the first `/`.

**Built-in aliases.** If you configure **no** `[aliases]` at all, Sycamore
ships a working set, temperature-tuned by purpose (warm for conversation, cool
for work where correctness beats variety):

| Alias      | Resolves to                   | Temperature     |
| ---------- | ----------------------------- | --------------- |
| `default`  | `chat`                        | inherits `chat` |
| `chat`     | `anthropic/claude-sonnet-4-6` | `0.4`           |
| `fast`     | `anthropic/claude-haiku-5-5`  | unset           |
| `research` | `anthropic/claude-sonnet-4-6` | `0.1`           |
| `code`     | `anthropic/claude-sonnet-4-6` | `0.0` (greedy)  |

`code` runs greedy (`0.0`) so the agentic/edit path is as reproducible as
possible. `research` keeps a sliver of flexibility (`0.1`) without inviting
drift. `chat` sits warm enough to feel natural. `default` inherits `chat`'s
temperature through the indirection merge above.

> **⚠️ Gotcha: defining aliases replaces the built-ins entirely.** The moment
> your `[aliases]` block contains _any_ entry, you own the **whole** alias set.
> The built-ins are gone, not merged. Other subsystems reference aliases by
> name (e.g. `fast` for consolidation, compression, auto-titles and the
> housekeeping default). Startup only checks the aliases you define, so a
> partial block that defines only `chat` and drops `fast` boots fine, then fails
> with `Unknown model alias: "fast"` the first time one of those runs. If you
> customise aliases, define every name your config and the defaults rely on: at
> minimum `default`, `chat`, and `fast`.

### Per-alias parameters (table form only)

| Parameter        | Effect                                                                    |
| ---------------- | ------------------------------------------------------------------------- |
| `temperature`    | Sampling temperature.                                                     |
| `top_p`          | Nucleus sampling.                                                         |
| `max_tokens`     | Ceiling on tokens the model may **generate** in one response (see below). |
| `stop_sequences` | Strings that halt generation.                                             |

**`max_tokens` is your per-request output budget, not a provider cap.** When a
response hits it, it comes back truncated (often mid-tool-call) with
`stopReason = "max_tokens"`. When an alias doesn't set it, Sycamore falls back
to a built-in default of **4096**, for chat, triggers and program runs alike.
Raise it on aliases that produce long output (drafting, code, summarising fetched content) that keeps
getting cut off. But stay at or below ~16384: provider calls are non-streaming
today, and larger values risk HTTP timeouts even on models that could go higher
with streaming.

> Wiring up a model end-to-end? Run `sycamore model list` to see the models and
> aliases available to the node.

---

## Tools

### `[tools]`

```toml
[tools]
enabled = [
  "shell_exec", "web_fetch",
  "contact_search", "contact_show", "contact_note_add",
  "program_list", "program_show",
]
```

Every tool is **registered** automatically, but a tool is only offered to the
agent if it's listed in `enabled`. This is the primary capability switch for the
node. The list _is_ the agent's hands.

Tools worth knowing when choosing a set:

- **Filesystem:** `shell_exec`, `file_read`, `file_list`, `file_write`. The OS
  user account is the security boundary. `shell_exec` runs a full shell with no
  in-app allowlist (see its `safety.md`).
- **Web:** `web_fetch` (zero-config), `web_search` (needs a backend block,
  below; without one the tool doesn't exist, so listing it stops startup).
- **Address book:** `contact_search`, `contact_show` (read-only, slug-only: no
  identifiers leak to the model), `contact_note_add` (append-only bio writes).
- **Programs:** `program_list`, `program_show` (read-only, safe to enable by
  default). The mutating set (`program_create`, `program_update`,
  `program_pause`, `program_resume`, `program_cancel`) is **default-off**. Opt
  in once you trust the agent to set up its own recurring work. Program
  _deletion_ is admin-CLI only (`sycamore program delete`), never a tool.
- **Utilities:** `calculate`, `date_time`, `network_info`, `package_info`,
  `random`, `service_status`, `directories` (reports the resolved well-known
  directories, paths + existence, handy for verifying `[directories]`).
- **Conditional:** `secret_get`/`secret_list`/`secret_set`/`secret_delete`
  (only when `[secrets] passphrase` is set; listing them without it stops
  startup). `secret_get` reports a secret's name, label and how to inject
  it, never its value: the agent uses a secret in a command through
  `shell_exec`'s `secrets` field, so the value never enters the conversation.
- **Always on, not listed here:** `catalog_read`, which opens long-term memory
  topics. The memory block in every request depends on it, so it can't be
  switched off, and it's read-only and confined to the memory folder. Also
  `note_to_self`, which is on whenever `[monologue]` is enabled and doesn't
  exist otherwise, so listing it with the monologue off stops startup. And
  `backup_search`, `backup_restore` and `backup_create`, which are on whenever
  `[backup] dir` is set and don't exist otherwise. And `form_open`, which is on
  whenever `[forms] enabled` (the default), though a chat turn offers it only
  when the client can show forms. And `chat_attach`, which is on
  whenever `[attachments] enabled = true`.
- **MCP tools** (`<server>_<tool>`) **auto-enable** when their server is
  reachable. Do _not_ list them here.

> A wrong name in `enabled` is a hard startup error (the registry fails loud on
> an unknown tool). After the programs migration, any lingering `cron_*` /
> `task_*` entries must be swapped to `program_*` or the daemon won't boot.

### `[tools.shell_exec]`

`shell_exec` always saves each command's stdout/stderr to an owner-private file
under `<data>/shell-output/` (a re-queryable, auditable log). The token threshold
governs only the **inline** response. Output at or under `output_max_inline_tokens`
(2000) is shown inline verbatim. Larger output is snipped to `output_head_lines`
(50) + a `__SNIPPED__` marker + `output_tail_lines` (30), with the file path in
the result so the agent greps the file rather than re-running the command. The
buffer dir is reaped by the `shell_output` housekeeping target (below). Leave these
at default unless the inline slices are too small or large for your work.

### `[tools.web_fetch]`

Native HTML-to-readable-text fetching. The knobs you might touch:
`max_response_bytes` (5 MB default cap), `timeout_seconds` (30),
`respect_robots_txt` (true: opting out per-call is audited), and
`allow_internal` (false: the gate for fetching internal addresses).
`max_redirects` (5) caps how many redirects one fetch follows, and
`user_agent` changes how Sycamore names itself to the sites it fetches.

`max_response_bytes` and `timeout_seconds` are ceilings as well as defaults:
the agent can ask for less on a call, never more.

"Internal" means anything that isn't ordinary public unicast: loopback,
private and CGNAT ranges, link-local (including the cloud metadata address
`169.254.169.254`), IPv6 unique-local and link-local, multicast, reserved and
documentation blocks, IPv6 addresses that carry one of those IPv4 addresses
(mapped, NAT64, 6to4), and host names ending `.local`, `.internal`,
`.localhost` or `.home.arpa`. The check runs when each connection is made, on
every redirect, and for `robots.txt` too, and the connection goes to the
address that was checked. A host with any internal DNS answer is refused. With
`allow_internal = true`, the agent still has to pass `allow_internal: true` on
the call.

### `[tools.web_search]`

`web_search` needs a backend. Unlike `web_fetch` there's no zero-config option,
because every backend needs an endpoint or key.

```toml
[tools.web_search]
backend = "brave"            # or "searxng" (self-hosted)

[tools.web_search.brave]
api_key = "BSA-..."          # https://api.search.brave.com/

# [tools.web_search.searxng]
# endpoint = "https://searx.local"   # no key: self-hosted
```

Result counts (`default_max_results`, 10, and `hard_max_results`, 25) and the
per-search `timeout_seconds` (15) can be changed; `[tools.web_search.brave]
endpoint` points at a different Brave API address. Rate-limit controls
(`min_interval_ms`, 0; `rate_limit_retries`, 1; `rate_limit_backoff_ms`, 1000)
exist for operators hitting provider 429s. The defaults are fine until you do.

---

## Memory & housekeeping

Memory is layered (core / long-term / short-term) and largely self-managing. The
config here is **tuning**, not wiring. Sensible defaults mean most operators
change little. For the conceptual model and the tidy passes, read the dedicated
[housekeeping guide](housekeeping.md). This is the knob list.

### `[memory]` and the consolidation/compression sweeps

```toml
[memory]
strategy = "standard-2026-04"
```

`strategy` selects the memory manager. There's one shipped strategy today.

- **`[memory.consolidation]`**: when a conversation grows past a threshold, it's
  summarised. `threshold_tokens` (8000) is the absolute fallback.
  `threshold_pct` (a percentage of the model's context window, up to 100) is
  preferred when the model's context size is known. It matters most when you
  route aliases at small-context local models. A pass shrinks the live
  conversation to about `target_pct` (40) percent of the threshold, but always
  keeps the last `min_keep_turns` (8) turns. `model_alias` (`fast`) and
  `temperature` (0.2) drive the summarising. `idle_timeout_minutes` is accepted
  but nothing reads it; `sycamore doctor` flags it so you can delete it.
- **`[memory.compression]`**: a post-turn sweep that compresses older turns.
  `hot_buffer_size` (3) is how many recent turns stay raw for immediate
  follow-up. Set 0 to compress everything. `enabled = true` by default, and
  `model_alias` (`fast`) is the model that does the compressing.
- **`[memory.short_term]`** / **`[memory.long_term]`**: `max_size_kb` (and
  short-term `max_age_hours`) are still accepted but nothing reads them today;
  they've left the sample template, and `sycamore doctor` flags them.
  What matters is the long-term **topic-decant rollup** shape
  (`max_daily_files`, 14; `decant_batch_size`, 4; `misc_promote_bullets`, 10). The rollup
  keeps recent daily memory files raw and decants older ones into curated
  per-topic files. It's driven by the `long_term` housekeeping target.
  Long-term memory reaches each request as a **catalog**: an index of topics,
  pinned topics in full up to `pin_budget_tokens` (16384), and daily notes from
  the last `recent_dailies_days` (3) in full. The agent opens other topics with
  the `catalog_read` tool. `topic_max_tokens` (3072) is where the decant splits
  a topic.
- **`[memory.core]`**: `max_tokens` (6000) is core memory's budget. `core.md`
  is loaded into every request; the `core` housekeeping target files new facts
  into sections and, while core is over budget, moves sections down to
  long-term memory. Mark a section `## Heading <!-- keep -->` to keep it in core
  for good.
- **`[memory.dream]`**: `schedule` and `emergency_threshold_kb` are accepted
  but not used (`sycamore doctor` flags them). The nightly dream runs from the `sycamore-dream.timer` systemd
  unit (03:00 local time), so change its schedule there.

> All size decisions here are measured in **estimated tokens** via the shared
> token estimator, so thresholds compare sensibly across subsystems.

### `[vault]`

Per-file version history for Sycamore's internal markdown (memory tiers,
address-book bios, `SOUL.md` / `SAFETY.md`). First-party subsystems snapshot a
file before overwriting it, so a bad rewrite rolls back with
`sycamore vault restore`. `retention_days` (90) and `min_keep` (10) bound the
pruning: delete versions older than the retention window, but always keep at
least `min_keep` recent ones per file. This is fine-grained per-file undo,
distinct from a whole-agent backup.

### `[housekeeping]`

The out-of-process tidy passes, run from the `sycamore-housekeeping.timer`
systemd unit. **Off by default** (`enabled = false`). Opt in after previewing
with `sycamore housekeeping --dry-run`.

`targets` (`["bios"]` by default) selects which domains run. They fall into two
families:

- **LLM tidies**: `bios`, `core`, `long_term`. The decision that matters most
  here is **`model`**: it defaults to the `fast` alias, only because that's
  the one alias sure to exist. Deciding what to keep, merge and move is
  quality-sensitive, so set it yourself. In validation a fast model was
  timid (stale facts left behind) while a Sonnet-class model did the real job.
  Point it at a mid-range model, not your cheapest. Add `"core"` and
  `"long_term"` (together: core hands demoted material to the decant) once
  you're happy with each on your data. `temperature` (0.2), `max_tokens` (8192),
  `rollup_max_tokens` (16384, for a long-term decant) and `min_dream_sections`
  (3, how many `## Dream updates` sections a bio needs before it's tidied) are
  the other knobs. `core_min_growth_tokens` is no longer used and can be
  removed.
- **Backup** (no model call): `backup` runs a full backup before the other
  targets. It needs `[backup] dir`; listing it without one stops Sycamore at
  startup. See [Backup](#backup).
- **Components** (no model call): `components` installs approved hub updates
  to the helpers you've already installed. It needs `[hub] url`. See
  [Hub & components](#hub--components).
- **Deterministic prune sweeps** (no model call): `conversations` (reap
  ephemeral program/cron iteration threads), `programs` (reap terminal programs:
  run history, never their workspace), `shell_output` (reap buffered
  `shell_exec` output files), `captures`, `self_notes` (read
  `note_to_self` notes, plus a daily note summary) and `tempfiles` (editor
  backups such as `SOUL.md~` and `#core.md#` in `~/.sycamore` and helpers).
  Age-gated by
  `ephemeral_conversation_retention_days` (14), `monologue_retention_days` (30,
  for finalised inner monologues), `terminal_program_retention_days`
  (30), `shell_output_retention_hours` (24, **hours**), `capture_retention_hours`
  (168), `self_notes_retention_days` (14) and `tempfiles_retention_hours` (24,
  **hours**). They delete outright (no vault), so
  `--dry-run` first.

See the [housekeeping guide](housekeeping.md) for the full picture.

---

## Backup

### `[backup]`

Backs the node up into one directory: a live **mirror** of the agent's
directories plus timestamped **snapshots** of it. **`dir` is the switch**: with
no `dir`, backups are off and the agent's backup tools don't exist. There's no
built-in default, but a new install's template sets `dir = "~/backups"`.

- `dir`: where the mirror, snapshots and restores live. Must not be inside a
  backed-up directory. Kept owner-only.
- `extra_dirs`: directories to back up besides the Sycamore directory and
  `[directories] helpers` and `projects`, e.g. `["~/Notes", "~/scripts"]`. All
  must be inside your home directory.
- `excludes`: rsync exclude patterns. Setting it **replaces** the built-in list
  (`node_modules`, `__pycache__`, `.venv`, `venv`, `*.pyc` and the Python tool
  caches).
- `snapshot_max_days` (60): snapshots older than this are deleted after each
  snapshot.

With `dir` set, Sycamore won't start without `rsync` on the `PATH`. The
database is copied with SQLite's online backup API, not rsync, so it's safe
while the daemon runs (SQLite only). Run backups from cron with
`sycamore backup full`, or add `"backup"` to `[housekeeping] targets`. See the
[backup guide](backup.md).

---

## Hub & components

### `[hub]` and `[components]`

Shares helpers between agents through a sycamore-hub. **`url` is the switch**:
with no `url`, every `sycamore components` command refuses and the
`components` housekeeping target is skipped.

```toml
[hub]
url = "http://sycamorehub.local:4020"   # no /v1 on the end
# token_secret = "socials_token"

[components]
# cache_keep = 3
```

- `url`: the hub's base address, `http://` or `https://`. Anything else stops
  startup.
- `token_secret`: the name of the secret holding this agent's hub token
  (default `socials_token`, the one the `socials` helper uses). The token lives
  in Sycamore's secrets, so `[secrets] passphrase` must be set.
- `cache_keep` (3): how many releases of each component to keep locally, for
  `sycamore components rollback`.

Add `"components"` to `[housekeeping] targets` to install approved updates
overnight. New helpers are never installed automatically. See the
[components guide](components.md).

---

## Uploads

### `[uploads]`

Lets people chatting in sycamore-web send the agent a file. The daemon checks
the size and extension, scans the file with ClamAV and saves it in the agent's
`~/Downloads/`. Until the agent has filed it somewhere sensible, the person's
messages in that conversation carry a short note about it. **`enabled` is the
switch**: when it's off, the web hides its upload button.

```toml
[uploads]
enabled = true
# max_bytes = 10485760
# extensions = ["xlsx", "xls", "ods", "csv", "tsv", "pdf", "docx", "odt", "txt", "md", "json", "png", "jpg", "jpeg", "webp", "gif"]
# scan = "clamdscan"
# reminder_hours = 24
# reminder_max_messages = 5
```

- `enabled` (false): whether the agent accepts uploads at all.
- `max_bytes` (10485760, 10 MiB): the largest file accepted, at most 64 MiB.
- `extensions`: the file types accepted, lower case with no dot.
- `scan` (`clamdscan`): `clamdscan` needs `clamd` running; `clamscan` loads the
  virus database on every scan, which is slow on a Pi. With uploads on, the
  daemon won't start if the scanner is missing. `off` turns scanning off and
  has to be set explicitly.
- `reminder_hours` (24) and `reminder_max_messages` (5): how long a file the
  agent hasn't filed keeps getting a note, and how many notes it gets at most.

---

## Attachments

### `[attachments]`

Lets the agent attach a file to its chat reply: an image it made, a
spreadsheet, a zip. The agent calls `chat_attach`, the daemon copies the file
into `<data>/attachments/`, and the reply carries the file's name, type and
size. The person downloads it from the chat, and sycamore-web shows images
inline. Copies are deleted after `retention_days`, and backups skip them.
**`enabled` is the switch**: when it's off, the agent has no `chat_attach`
tool. `[uploads]` is the other direction, files coming in.

```toml
[attachments]
enabled = true
# max_bytes = 10485760
# retention_days = 7
# max_per_conversation = 50
# extensions = ["png", "jpg", "jpeg", "webp", "gif", "xlsx", "ods", "csv", "md", "txt", "json", "pdf", "zip"]
```

- `enabled` (false): whether the agent can attach files at all.
- `max_bytes` (10485760, 10 MiB): the largest file it can attach, at most 64
  MiB. Separate from `[uploads] max_bytes`.
- `retention_days` (7): how long a copy is kept. After that the chat still
  shows the file, marked expired.
- `max_per_conversation` (50): the most live attachments in one conversation,
  a backstop against an agent stuck in a loop.
- `extensions`: the file types it can attach, lower case with no dot. Only the
  types listed in the default are known; anything else stops startup.

---

## Directories, projects & scheduling

### `[directories]`

Where things live on disk. Most paths are derived from `~/.sycamore/` and rarely
overridden. The two you might set are `helpers` (operator-written executables,
default `~/helpers`) and `projects`:

```toml
[directories]
# helpers = "~/helpers"
projects = "~/Projects/"
```

**`projects` is the centre of gravity.** The agent runs as its own POSIX user,
so its workspace root and "the projects directory" are the same thing:
`~/Projects/` by default. Programs run their prompts against state that lives
here. Helpers act on it. Your day-to-day work with the agent happens here. This
is where program/project workspaces are created.

> **Migration note.** `projects` superseded the old `[tasks].workspace_root`.
> If your TOML still has `[tasks].workspace_root`, it's honoured as a
> **deprecated alias** with a startup warning. `[directories].projects` wins
> when both are set. Move it at your leisure. The alias is removed in a later
> release.

The remaining directory keys (`sycamore`, `handlers`, `memory`, `data`, `addressBook`,
`documents`/`downloads`/`pictures`/`music`/`videos`, `docs`) resolve under home
by default. Override only for non-standard layouts.

### `[scheduler]`

How the program scheduler paces itself:

```toml
[scheduler]
max_concurrent_runs = 4       # how many programs may run at once
fallback_tick_seconds = 60    # base scan interval
```

`max_concurrent_runs` bounds parallelism across all due programs.
`fallback_tick_seconds` is how often the scheduler wakes to look for work.
Four more keys exist for unusual cases: `candidate_budget_per_tick` (50),
`shutdown_grace_seconds` (30), `trigger_retry_limit` (3) and
`trigger_retry_backoff_seconds` (30). Defaults suit a single node comfortably.

> A **program** is the unified successor to the old "task" and "cron" concepts:
> a future-invoked prompt with a schedule and a lifecycle. Each program carries
> its **own** cadence and model, so there's no global iteration-cadence knob
> here any more. `[tasks] default_iteration_cadence_seconds` is still accepted
> (it must be at least 10) but nothing reads it. See the
> [programs guide](./programs/overview.md).

---

## Gateways

### `[gateways.chat]`

The operator's direct chat surface: the chat socket, used by the TUI and the
web UI. Single-operator, so no rate limits. The one setting of note is `inbound_media_paths`: the allowlist for
auto-attaching an image when you paste an absolute image path into chat. Left
unset it is empty, so auto-attach is **off**. To turn it on, list the prefixes,
for example `["~/Pictures/", "~/Documents/", "~/Projects/"]`. `["/"]` allows
anything readable.

WhatsApp support has been removed. A `[gateways.whatsapp]` section (or
`[gateways.whatsapp.inter_agent]`) left in `sycamore.toml` stops the daemon at
startup with a message saying to delete it.

---

## MCP servers

### `[mcp]` and `[[mcp.servers]]`

Sycamore can act as a **client** to remote MCP servers, exposing their tools to
the agent namespaced `<server>_<tool>` (e.g. `acme_search_companies`).
This slice supports remote streamable-http, public (no-auth) servers.

```toml
[mcp]
# health_check_interval_seconds = 3600   # re-probe cadence; min 60
# request_timeout_seconds = 30           # per-call bound; min 1

[[mcp.servers]]
name = "acme"
url = "https://api.acme.example/mcp"
enabled = true
```

MCP tools **auto-enable** when their server is reachable. They don't go in
`[tools].enabled`. Their output is treated as untrusted remote data (a safety
note rides on every MCP tool). A server that's down at startup and comes up
later is picked up on the next health probe. No daemon restart needed. Add one
`[[mcp.servers]]` table per server. See [mcp.md](./mcp.md).

---

## Activity signals

### `[activity]` and `[activity.mqtt]`

Outbound telemetry as the agent moves between idle and working: for animating a
front-panel LED, logging activity, etc. **Outbound only. It never feeds back
into the agent.** Two independent, optional consumers:

```toml
[activity]
# hook = "/home/zee/bin/sycamore-activity.sh"   # run fire-and-forget per signal
# hook_timeout_ms = 5000

[activity.mqtt]
# broker_url = "mqtt://127.0.0.1:1883"
# topic_prefix = "sycamore/zee"
# username = ""
# password = ""
# qos = 0
```

The `hook` executable receives the event name as `$1` and the signal JSON on
stdin (no shell, wrap args yourself). The MQTT `state` topic is **retained**,
so a subscriber connecting at any time immediately learns the current busy/idle
state (a restarted LED daemon re-syncs instantly). Broker credentials live here
because this file is already mode 0600.

---

## Secrets

### `[secrets]`

Agent-level encrypted credential storage: WordPress app passwords, API keys,
SMTP creds the agent uses at runtime. Leave the section out entirely to disable
the secrets subsystem.

```toml
[secrets]
backend = "encrypted-file"     # only adapter in v1
# file = "~/.sycamore/secrets.enc"   # default: <data>/secrets.enc
passphrase = "your-strong-passphrase-here"
```

`passphrase` is the master key for the encrypted-file backend, and it's what
switches secrets on: `backend` defaults to `"encrypted-file"`, so a passphrase
on its own is enough. With `backend` or `file` set but no passphrase, Sycamore
logs a warning and the secret tools don't exist. Any other `backend` value stops
startup. Generate a strong passphrase (`openssl rand -base64 32`). The 0600
mode gate on `sycamore.toml` is what protects this value at rest.

Sycamore opens the store at startup, so a wrong passphrase or a damaged file
**stops the daemon**. That includes changing the passphrase: the existing store
can't be opened with the new one. There's no automated re-key in v1 (decrypt
with old, re-encrypt with new). Future backends (`pass`, `keepassxc`, `vault`, system keyring) will plug
in without core changes.

### Secrets in tool results

Sycamore replaces every secret value it knows about with a placeholder in what
tools return, before the result is stored, sent to the provider or seen by
memory. `shell_exec` output is redacted before it's written to the shell-output
buffer files too. If the agent runs `cat ~/.sycamore/sycamore.toml` or a helper prints its
environment, the key comes back as `[redacted secret: providers.anthropic.api_key]`
and the log shows a warning naming the tool and the secret.

It knows about:

- every `api_key`, `password`, `passphrase`, `token` and `secret` value in
  `sycamore.toml`, in any table, and the password in `[database] connection`;
- every secret in the store, checked again before each batch of tool calls, so
  one added with `sycamore secret set` while the daemon runs is covered from the
  next tool call.

It matches exact values, including a value escaped inside JSON. A value shorter
than 8 characters isn't redacted, because it would match ordinary text. An
encoded or split value gets through, and so does a secret Sycamore doesn't hold,
such as a helper's own credentials file. This catches the accidental read; it
isn't a barrier against an agent working around it. The agent runs as the same
user as the daemon, so the OS is still what protects the files themselves.

---

## Forms

### `[forms]`

Input forms: the agent asks for details in a dialog the chat client draws, and a
secret field goes straight into the secret store. See [forms.md](./forms.md).

```toml
[forms]
# enabled = true          # on by default
# expiry_minutes = 60     # how long a form waits for an answer; at most 10080 (a week)
```

`enabled` registers `form_open` and lists the `forms` capability in `welcome`.
A chat turn offers the tool only when its client said it can show forms, so a
client without forms, a program or the monologue never sees it. Secret fields
need `[secrets] passphrase`. An unanswered form expires after `expiry_minutes`.

---

## Context TOC blocks

### `[context_toc]`

For each listed directory that contains a `TOC.md`, Sycamore injects that file
as a system block so the agent knows the corpus exists and can `file_read` into
it on demand. The agent, operator, or a helper maintains each `TOC.md`; Sycamore
only injects it.

```toml
[context_toc]
# dirs = ["~/Projects", "~/Notes"]
# max_tokens_per_toc = 2000
```

Only the listed directories are read. A stray `TOC.md` elsewhere is inert.
Over-budget bodies are truncated with a visible, logged marker (never silently).
Sycamore's own bundled docs (`~/.local/share/sycamore/docs`) are **always**
injected automatically. You don't list them here.

---

## Inner monologue

### `[monologue]`

The agent's persistent inner monologue, and `note_to_self`, the tool chats use
to leave it notes. **On by default.** See the
[inner monologue guide](programs/monologue.md).

```toml
[monologue]
# enabled = true
# note_max_tokens = 80                 # largest note, in estimated tokens
# notes_per_conversation_per_day = 5   # per conversation, rolling 24 hours
# max_pending_notes = 50               # unread notes before new ones are refused
```

`enabled` turns on `note_to_self` and lets programs with
`conversation_mode = "monologue"` run. The three caps keep notes terse; each is
a positive whole number. A note refused by a cap is a tool error the agent sees
and a `warn` line in the log.

Notes are only read by a monologue program, so an agent needs one. `sycamore
init` prints the command that creates a "reflections" program on the daydream
schedule, and `sycamore doctor` warns when the monologue is on but no monologue
program is active.

---

## Daydreams

### `[daydream]`

The daydream timer runs one non-urgent program (one created with
`daydream: true`) when the agent has been idle for a while. See the
[daydream guide](programs/daydream.md).

```toml
[daydream]
enabled = true               # on by default
idle_minutes = 20            # no human conversation for this long
min_gap_minutes = 60         # at least this long between daydreams
max_per_day = 8              # most daydreams in one agent-local day
window = "09:00-21:00"       # agent-local time; may cross midnight
```

`max_per_day` is the money guard: the worst case is that many program runs a
day. The window is the host's local time, `"HH:MM-HH:MM"` with the end
exclusive, and a malformed one stops startup. A daydream never fires while a
dream or housekeeping pass holds the memory lock. Each agent has its own
settings, so a night-shift agent can use `window = "21:00-05:00"`.

#### `[[daydream.periods]]`

Instead of one window, the day can hold several periods, each with its own
idle time and gap. Outside every period, no daydreams.

```toml
[daydream]
enabled = true
max_per_day = 20             # still one cap for the whole day

[[daydream.periods]]
window = "06:00-08:30"
idle_minutes = 10
min_gap_minutes = 30

[[daydream.periods]]
window = "08:30-17:30"
idle_minutes = 20
min_gap_minutes = 60
```

Each period needs all three keys. Startup stops if a period is missing one,
has a key it doesn't know, or overlaps another period, and if `periods` is set
alongside the flat `window`, `idle_minutes` or `min_gap_minutes`. The gap is
measured from the last daydream in any period. An unknown key directly under
`[daydream]` also stops startup.

---

## Capture (debugging)

### `[capture]`

Writes the full request + response to `<data>/captures/` (normally
`~/.sycamore/data/captures/`) as JSON: the on-disk equivalent of the chat
socket's `/capture` command, for turns the scheduler starts. Both default
**off** (real disk I/O per turn when on):

```toml
[capture]
# triggers = false     # every scheduler-dispatched Flow A trigger (events)
```

Turn these on when you need to confirm exactly what the model received (which
tools were on the request, how the prompt was assembled). Captures are pruned
by the `captures` housekeeping target (a week by default,
`[housekeeping].capture_retention_hours`), so it's safe to leave them on if
that target is enabled. `iterations` captured the old task iterations; program
runs don't honour it, so it has no effect today. Before 0.53 they went to `var/captures/` under the
daemon's working directory; the daemon warns at startup if that old directory
is still there, and it can be deleted.

---

## Server plumbing

The remaining sections are standard operational settings; defaults work for a
single loopback node.

### `[http]`

```toml
[http]
enabled = false      # off by default
host = "127.0.0.1"   # loopback only by default
port = 3000
```

The HTTP listener is off unless you set `enabled = true`. Nothing in Sycamore
needs it: chat, the CLI and the scheduler use the socket and the database. The
route that matters is `POST /events`, for outside systems that push events into
the agent with a bearer token. With it off, several agents can share a host
without a port each. If one of them needs `/events`, enable it on that one.

Change `host` to `0.0.0.0` only if you genuinely want remote access. Remember
the **OS firewall is the real boundary**, not Sycamore.

### `[database]`

```toml
[database]
client = "better-sqlite3"   # or "pg", "mysql2"
# file = "~/.sycamore/data/sycamore.sqlite"           # sqlite path
# connection = "postgres://user:pass@host:5432/sycamore"   # pg / mariadb
```

SQLite is the default and needs nothing. For Postgres/MariaDB set `client` and a
`connection` string.

### `[log]`

```toml
[log]
level = "info"            # "debug" | "info" | "warn" | "error"
# startup_summary = true  # the boot diagnostic banner (default: true dev, false prod)
```

`info` shows normal operational events. `debug` is very noisy. `warn`/`error`
narrow to problems. Logs are human-readable lines on stdout/stderr, not JSON.

### `[chat]`

The chat socket other tools (the TUI, sycamore-web) connect over.

```toml
[chat]
# socket_path = "/run/sycamore/agent.sock"
# socket_group = "users"
# show_program_conversations = true
# show_monologue_conversations = true
# since_previous_minutes = 60
# operators = ["paul"]
```

`operators` lists the POSIX logins that may run operator-only commands over the
socket. Today that's `/dream`, which runs memory consolidation for the whole
agent at the operator's cost. Anyone else who can chat (a teammate on
sycamore-web) is refused it. Unset or empty means nobody can, and the operator
runs `sycamore memory dream` from the shell instead.

Defaults to `/var/sycamore/<agent_user>.sock` in production (inheriting the
`sycamore` group via that directory's setgid bit) and a path under the project
`var/` in development. Set `socket_group` only when you point `socket_path`
somewhere without group inheritance. Otherwise the socket lands in the agent's
primary group and no other account can connect. A group misconfig here logs a
warning but does **not** take the daemon down. The chat socket is optional.

Every message the agent receives starts with a tag giving the local time it
was sent, such as `<sent at="Fri 2026-10-09 10:15 BST" since_previous="3 days"/>`.
It's built from the turn's stored time, so the agent knows today's date and can
see how long ago earlier turns were. `since_previous` appears only when at least
`since_previous_minutes` (60) have passed since the turn before.

`max_tool_rounds` (20) caps how many tool rounds one interactive chat turn may
take. Raise it if the log shows "tool loop hit max rounds" part way through a
job. Programs carry their own cap. `auto_title_after_turns` (3, or `0` for off)
and `auto_title_model` (`fast`) control automatic conversation titles.

Every program run spins up a throwaway `(program)` conversation, and on a busy
node those swamp your real chats in a client's `/switch` list. The switcher
hides them by default; set `show_program_conversations = true` to see them,
which is handy when you want to inspect how a program behaved.

`show_monologue_conversations = true` also lists the agent's
[inner monologue](programs/monologue.md) conversations, so you can read what it
has been thinking about. Off by default. Monologues are always read-only:
anything sent into one is refused.

> Building a client against this socket? The full wire protocol is documented
> in the [chat-socket protocol reference](sycamore-protocol/overview.md).

---

## See also

- **`templates/sycamore-sample.toml`**: the shipped template, canonical for
  exact defaults.
- The **startup-summary banner** (`[log].startup_summary`): prints the resolved
  Configuration / Tools / Providers / Secrets / Helpers at boot.
- `sycamore <command> --help`: authoritative for CLI behaviour.
- [Programs](./programs/overview.md): the recurring / until-done work model.
- [Housekeeping](housekeeping.md): the memory/bio tidy passes in depth.
