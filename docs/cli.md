---
title: The sycamore admin CLI
summary: The complete operator reference for the `sycamore` command-line tool: the human operator's primary interface to a node outside of chat. Covers invocation, the shared conventions (short-id prefixes, `--force`, `--help`, output shapes), and every command group: identity & trust (principals, API keys, secrets, contacts), conversations & chat, automation (programs, triggers), memory & upkeep (dream, catalog, housekeeping, vault), and system plumbing (backup, database, models, helpers, components, init). Commands that mutate Sycamore's own state are marked.
updated: 2026-10-14
---

# The admin CLI tool

`sycamore` is the operator's primary interface to a node outside of chat. It
manages principals, API keys, secrets, contacts, conversations, programs,
memory, backups, hub components and the database itself. It talks to the
database **directly**, so it works whether or not the daemon is running. That's
the point: it's how you inspect and repair a node, including when the agent is
stopped.

> **For the human operator.** The admin CLI writes directly to Sycamore's own
> state, deliberately bypassing the proposal-and-review flow the agent's tools
> go through (per the "trust data is admin-CLI only" rule in
> [`CLAUDE.md`](../CLAUDE.md) and the design notes). It exists for the person
> who owns the node. The agent _can_ reach it through `shell_exec` (nothing at
> the OS level stops it), so the restraint is stated as a principle in
> `SAFETY.md`: **the agent must ask the operator before each invocation**, and
> should prefer its own tools otherwise. Subcommands that mutate state are
> marked **✎** below.

> **Not the in-conversation `/`-commands.** The `/new`, `/model`, `/dream` …
> verbs you type _into a conversation_ are a separate surface. See
> [`slash-commands.md`](./slash-commands.md). This page is only the shell CLI.

---

## Invocation

The package ships two binaries:

| Binary            | What it is                                                       |
| ----------------- | ---------------------------------------------------------------- |
| `sycamore`        | The admin CLI documented here.                                   |
| `sycamore-daemon` | The long-running agent process. Takes no subcommands, just runs. |

How you invoke the CLI depends on how Sycamore is present on the host:

- **Installed globally** (`npm install -g @headwall/sycamore`): run `sycamore <command>`.
- **From a git checkout**: run `./bin/sycamore <command>`. The launcher uses the
  compiled `dist/` build if present, otherwise falls back to `tsx` against the
  TypeScript source, so it works with or without a build.

Three subcommands use slim entry points that bypass the daemon's config
pipeline: `sycamore init` (runs _before_ `~/.sycamore/sycamore.toml` exists),
`sycamore doctor` (reports on a config that may be too broken to load) and
`sycamore provider` (puts the first API key in place). Every
other subcommand loads the full config.

```bash
sycamore --version          # print the version
sycamore --help             # list every command group
sycamore <group> --help     # detail for one group, e.g. `sycamore program --help`
```

---

## Conventions

These hold across the whole CLI:

- **`--help` at every level.** `sycamore <group> --help` and
  `sycamore <group> <subcommand> --help` both work and are the authoritative,
  always-current source. When this doc and `--help` disagree, trust `--help`.
- **Short-id prefixes.** Commands that take a conversation, program or
  trigger `<id>` accept a leading prefix of the UUID, not just the full id.
  `program` refuses an ambiguous prefix; `conversation` and `trigger` act on the
  first match, so give them a prefix long enough to be unique. Contacts take the full id or the slug, API keys take the key id
  `apikey list` shows, and principals take the full id. Use `list` to find one.
- **`--force` confirms.** There are no interactive prompts. Destructive
  subcommands (`delete`, `revoke`, `restore`, …) refuse to act until you re-run
  them with `--force` (some only in the riskier cases, such as a program
  that's still active). The `database restore` command _always_ requires it.
- **Output shapes.** `list` subcommands print a table. `show` subcommands print
  key-value metadata (often followed by a related table). A few commands offer
  `--json` for machine-readable output.
- **✎ marks a mutating subcommand**: one that writes Sycamore's own state. Per
  the principle above, these are the ones the agent must get operator
  confirmation for. Unmarked subcommands are read-only.

---

## Identity & trust

The highest-trust surface: who can talk to the agent, what credentials exist,
what secrets it holds, who's in the address book. This is exactly the data the
agent's own tools may only _propose_ changes to. Direct writes live here.

### `principal`: principals (users, gateways)

| Subcommand                | What it does                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `principal list`          | List all principals. _(table: ID, Kind, Name, Created)_                                                                                                          |
| `principal show <id>`     | Show one principal's details, conversation + active-key counts.                                                                                                  |
| `principal create` ✎      | Create a principal. `--name` (required), `--kind user\|gateway` (default `user`), `--json`. A `user` principal also gets a linked contact and a placeholder bio. |
| `principal delete <id>` ✎ | Delete a principal and revoke its API keys. `--force` if it has conversations.                                                                                   |

### `apikey`: API keys for the HTTP listener

Keys are bearer tokens for `POST /events` on the HTTP listener, which is off by default (`[http] enabled`). Chat, the CLI and the scheduler go through the socket and don't need one.

| Subcommand                 | What it does                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apikey list`              | List keys. `--principal <id>` to filter, `--all` to include revoked.                                                                                         |
| `apikey issue` ✎           | Issue a key. `--principal` + `--label` (required), `--scopes` (default `chat`), `--expires <90d\|1y>`. **Prints the full plaintext key once**. Store it now. |
| `apikey revoke <key_id>` ✎ | Revoke a key by its short id. `--force` to skip confirmation.                                                                                                |

### `secret`: the agent's secret store

| Subcommand               | What it does                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secret list`            | List secret names + labels + timestamps. **No values.**                                                                                                   |
| `secret get <name>`      | Print a secret's plaintext value.¹                                                                                                                        |
| `secret set <name>` ✎    | Store/update a secret. Supply the value via exactly one of `--value` (visible on argv, avoid), `--from-env <VAR>`, or `--from-stdin`. `--label` optional. |
| `secret delete <name>` ✎ | Delete a secret. `--force` to skip confirmation.                                                                                                          |
| `secret import` ✎        | Bootstrap: copy an env var into the store. `--from-env <VAR>` + `--as <name>` (required), `--label` optional.                                             |

¹ `secret get` is read-only but reveals a plaintext credential to the terminal
(and shell history / scrollback). Treat it as sensitive.

### `contact`: the address book

| Subcommand                                          | What it does                                                                                                                                                     |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contact list`                                      | List contacts. _(table: ID, Name, Slug, Principal, IDs, Created)_                                                                                                |
| `contact show <id-or-slug>`                         | Full detail: identifiers table + the bio preview as the agent would see it.                                                                                      |
| `contact create` ✎                                  | Create a contact. `--name` (required), `--notes`, `--agent` (mark as another autonomous agent).                                                                  |
| `contact set <id-or-slug>` ✎                        | Update attributes: `--name`, `--dob YYYY-MM-DD` (empty string clears), `--agent` / `--no-agent`.                                                                 |
| `contact add-id <contact>` ✎                        | Add an identifier. `--kind` + `--value` (required); `--label`, `--primary`, `--gateway`.                                                                         |
| `contact remove-id <identifier-id>` ✎               | Remove an identifier.                                                                                                                                            |
| `contact set-id <identifier-id>` ✎                  | Edit an identifier's flags/label in place (alias: `set-flags`): `--primary`/`--no-primary`, `--gateway`/`--no-gateway`, `--verified`/`--no-verified`, `--label`. |
| `contact link-principal <contact> <principal-id>` ✎ | Link a contact to a principal.                                                                                                                                   |
| `contact unlink-principal <contact>` ✎              | Remove the principal link.                                                                                                                                       |
| `contact delete <id-or-slug>` ✎                     | Delete a contact and all its identifiers. `--force` for contacts that have identifiers.                                                                          |

> The `--gateway` flag on an identifier is load-bearing: it's what allows
> inbound access via that identifier. On a `posix_login` identifier it lets
> that login connect to the chat socket. Don't set it casually.

---

## Conversations & chat

### `conversation`: inspect & steer conversations (alias `conv`)

| Subcommand                              | What it does                                                                                                                                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conversation list`                     | List conversations. `--principal`, `--status`, `--limit` (default 20).                                                                                                                                                                            |
| `conversation show <id>`                | Metadata + recent turns. `--turns <n>` (default 10).                                                                                                                                                                                              |
| `conversation rename <id> [title...]` ✎ | Rename; omit the title to auto-summarise from the opening turns.                                                                                                                                                                                  |
| `conversation locale <id> [locale]` ✎   | Set/clear the BCP-47 locale (e.g. `en-GB`); omit to clear.                                                                                                                                                                                        |
| `conversation set-model <id> <alias>` ✎ | Set any conversation's model alias from the host. Aliases only, unlike `/model`, which also takes `provider/model`.                                                                                                                               |
| `conversation close <id>` ✎             | Finalize: drain the unconsolidated tail into short-term memory and mark closed. `--discard-memory` keeps the tail out of memory instead (turns already in memory are unaffected). A failed drain leaves the conversation open and exits non-zero. |

### Chatting with the agent

The CLI has no chat client. Chat with the agent from the Go TUI
([`sycamore-client`](https://github.com/headwalluk/sycamore-client)) or sycamore-web, which both connect over the chat socket.
The built-in `sycamore chat` was removed in v0.70.0. Inside a conversation you
steer the session with `/`-commands (`/new`, `/model`, `/dream`, …),
documented in [`slash-commands.md`](./slash-commands.md).

---

## Automation

Programs are the one kind of scheduled work. They replaced the old crons and
tasks, and the `sycamore cron` and `sycamore task` commands went with them in
v0.60.0. For the concepts and shapes, see the
[programs guide](./programs/overview.md). This is the command reference.

### `program`: programs (M46)

| Subcommand              | What it does                                                                                                                                                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `program list`          | List programs. `--all` includes terminal (completed/cancelled/failed) ones. _(table: ID, Name, Shape, Timing, Status, Model, Runs, Last, Next run)_                                                                                                |
| `program runs <id>`     | Recent run history. `--limit <n>` (default 20).                                                                                                                                                                                                    |
| `program show <id>`     | Full detail: config, timing, scope, vars, raw prompt.                                                                                                                                                                                              |
| `program create` ✎      | Create a program. `--name`, a prompt (`--prompt-file <path>`, `-` for stdin, or `--prompt <text>`) and exactly one timing (`--schedule`, `--cadence`, `--run-at` or `--daydream`). Owned by the operator unless `--owner` names another principal. |
| `program update <id>` ✎ | Change a program in place. Only the options given change; a new timing replaces the old one and recomputes the next run.                                                                                                                           |
| `program pause <id>` ✎  | Pause an active program (reversible, keeps prompt + timing).                                                                                                                                                                                       |
| `program resume <id>` ✎ | Resume a paused program, recomputing the next run from now.                                                                                                                                                                                        |
| `program cancel <id>` ✎ | Cancel for good (terminal; the row is kept for history).                                                                                                                                                                                           |
| `program delete <id>` ✎ | Permanently delete a program and its run history (admin-only). `--force` skips the active-program guard.                                                                                                                                           |

`program create` and `program update` take the same fields as the agent's `program_create` and `program_update` tools, and obey the same rules: the one-minute floor, the 4096-byte prompt cap, monologue programs always silent. The point of them is a prompt you wrote reaching the program word for word, and the same program on several agents from one file:

```bash
sycamore program create --name reflections \
  --prompt-file ~/helpers/socials/reflections-prompt.md \
  --daydream --conversation-mode monologue --no-skip-when-no-notes

sycamore program update <id> --prompt-file ~/helpers/socials/reflections-prompt.md
```

The other options: `--timezone` (with `--schedule`), `--shape`, `--description`, `--model`, `--allowed-tools <a,b>`, `--delivery auto|silent`, `--conversation-mode ephemeral|monologue`, `--skip-when-no-notes` / `--no-skip-when-no-notes`, `--max-iteration-seconds`, `--max-tool-rounds` and `--workspace`. On `update`, an empty `--description` or `--workspace` clears it, and `--max-tool-rounds 0` goes back to the default. `update` has no ownership check: like `pause` and `cancel`, it works on any program on the node.

### `trigger`: inspect the trigger queue (read-only)

| Subcommand          | What it does                                            |
| ------------------- | ------------------------------------------------------- |
| `trigger list`      | List queue entries. `--status`, `--limit` (default 20). |
| `trigger show <id>` | Entry metadata + formatted JSON payload.                |

---

## Memory & upkeep

See [`housekeeping.md`](./housekeeping.md) for the concepts behind these
(eligibility gates, the vault as the reversibility substrate).

### `memory`

| Subcommand                           | What it does                                                                                                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory dream` ✎                     | Run the dream consolidation (short-term → long-term). Prints a summary: files processed, long-term/core update status, bio updates, regenerated headlines, change events found and applied, duration. |
| `memory changes [--limit N]`         | List change events (things that stopped being true), newest first: status, search terms, the files each one edited, and any operator-owned file that needs you.                                       |
| `memory changes scan <files...>`     | Look for change events in existing notes (usually old dailies) and record them as pending. For an agent's backlog.                                                                                    |
| `memory changes apply [--dry-run]` ✎ | Run the change sweep now for every pending event. `--dry-run` prints each line it would replace or delete and writes nothing.                                                                         |

### `catalog`: long-term memory as a catalog

Long-term memory is the `memory` catalog: an index in every request, with the
agent opening topics on demand (see [`memory.md`](./memory.md#long-term-memory-is-a-catalog)).

| Subcommand                          | What it does                                                                                                                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `catalog list <catalog>`            | Every topic with its size, summary and pin.                                                                                                                                      |
| `catalog show <catalog> <entry>`    | One entry in full.                                                                                                                                                               |
| `catalog pin <catalog> <entry>` ✎   | Load a topic in full on every request (within `pin_budget_tokens`). Topics only, never dailies. Operator-only.                                                                   |
| `catalog unpin <catalog> <entry>` ✎ | Return a topic to the index.                                                                                                                                                     |
| `catalog stats <catalog>`           | Reads per entry over the last 30 days (`--days <n>`), with pin suggestions for topics opened in 3 or more conversations.                                                         |
| `catalog reindex <catalog>` ✎       | Write missing one-line summaries, one small model call per topic. `--refresh` rewrites them all; `--dry-run` lists the work; `--model <alias>` overrides `[housekeeping].model`. |

Writes are vault-snapshotted and hold the memory lock, so they can't collide
with a dream or housekeeping run.

### `housekeeping`

A single command (no subcommands) that tidies accreted state. The LLM tidies
(`bios`, `core`, `long_term`) de-duplicate and de-rot markdown. The `bios` tidy
is **one large LLM call per file** and can take a minute or two with no
incremental output; `core` and `long_term` make several smaller calls. That's
expected, not a hang. The deterministic prune sweeps (`conversations`,
`programs`, `shell_output`, `captures`, `self_notes`, `tempfiles`) are fast and need no model. See
[`housekeeping.md`](./housekeeping.md).

`sycamore housekeeping [options]` ✎ (read-only with `--dry-run`):

- `--target bios|core|long_term|conversations|programs|shell_output|captures|self_notes|tempfiles|backup|components`:
  restrict to a domain (repeatable). `backup` runs a full backup (see
  [`backup`](#backup-mirror-snapshots-and-status)). `components` installs
  approved updates to hub components, like `components update` (see
  [`components`](#components-helpers-from-the-hub)).
- `--contact <slug>`: restrict the bio tidy to a contact (repeatable).
- `--model <alias>`: override the model for this run.
- `--dry-run`: preview eligibility with no LLM call and no writes.
- `--force`: bypass the enabled flag and eligibility gates.
- `--retry-set-aside`: put long-term dailies set aside after three failed runs
  back in the queue.
- `--refile-section <heading>`: with `--target core`, move that section's facts
  into `## Unfiled` first so they're re-filed (the repair for a misfiled core).
- `--address-book <dir>` / `--memory-dir <dir>` / `--long-term-dir <dir>`:
  point a tidy at a copy of the data instead of the live tree (safe experimentation).

### `vault`: versioned-file inspection & rollback

| Subcommand                          | What it does                                                                                                          |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `vault list <file>`                 | List archived versions of a file, newest first (UTC ISO timestamps).                                                  |
| `vault diff <file> [dateTime]`      | Unified diff between a version and the live file (default: most recent).                                              |
| `vault restore <file> <dateTime>` ✎ | Roll the live file back to an archived version. Snapshots the current state first, so the restore is itself undoable. |

`<file>` is a path under `~/.sycamore/`, relative or absolute.

---

## System & infrastructure

### `backup`: mirror, snapshots and status

Needs `[backup] dir` in `sycamore.toml`; every subcommand refuses without it.
Errors go to stderr with a non-zero exit, so a crontab line that sends stdout to
`/dev/null` still gets cron's failure email. See [`backup.md`](./backup.md).

| Subcommand               | What it does                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `backup mirror` ✎        | Copy the live database safely, then rsync every backed-up directory into `mirror/`.                                     |
| `backup snapshot` ✎      | Archive the current mirror as `snapshots/<user>-<time>.tgz`, then delete snapshots older than `snapshot_max_days`.      |
| `backup full` ✎          | Mirror, then snapshot. The one to schedule.                                                                             |
| `backup status [--json]` | When the last mirror finished and how long it took; how many snapshots there are, their total size, and the newest one. |

Only one backup runs at a time; a second fails straight away.

### `attachments`: files the agent attached in chat

See [`attachments.md`](./attachments.md).

| Subcommand            | What it does                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| `attachments prune` ✎ | Delete attached copies past their expiry now. The daemon does this at startup and daily; doctor suggests it. |

### `database`: migrate, backup, restore (alias `db`)

| Subcommand           | What it does                                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `database migrate` ✎ | Apply pending migrations. `--status` shows what's pending without applying anything (read-only).                  |
| `database backup`    | Dump the database to stdout as SQL (engine-appropriate: `sqlite3` / `pg_dump` / `mysqldump`). Redirect to a file. |
| `database restore` ✎ | Restore from SQL on stdin. **Requires `--force`**: there is no interactive confirmation for a whole-DB overwrite. |

### `provider`: set a provider's API key

| Subcommand                      | What it does                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider set-key <provider>` ✎ | Put an `anthropic` or `openrouter` API key into `sycamore.toml`. The key comes from `--from-file <path>` or stdin, never an argument, and is never printed. Adds a `[providers.<name>]` table at the end, or the `api_key` line to one that's there. A key that's already set needs `--replace`. Comments are kept, and the file stays 0600. |

For scripts, such as the Podman setup, which hands the key over as a Podman
secret:

```bash
sycamore provider set-key anthropic --from-file /run/secrets/anthropic_api_key
```

By hand, without the key landing in your shell history: run
`cat | sycamore provider set-key anthropic`, paste the key, press Enter, then
Ctrl-D. The command refuses a key typed straight at it, so it has to come
through a pipe or `--from-file`; `--replace` changes a key that's already set.
If it refuses because the table is laid out in a way it doesn't edit (dotted
keys or an inline table), nothing is changed; edit the file by hand.

### `model`: inspect the model catalogue

| Subcommand           | What it does                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `model list`         | List models across configured providers. `--all` (every model, not just tagged), `--provider <name>`, `--refresh` (bust remote caches). |
| `model show <id>`    | Full catalogue record for one model (modalities, context window, auth, tags).                                                           |
| `model test [alias]` | Send a tiny completion through an alias (default `default`) to check the provider key works.                                            |

### `helpers`: operator-written helpers

| Subcommand                | What it does                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `helpers list`            | List the helpers the agent can see under the helpers directory, plus any skipped and why.                                                                   |
| `helpers validate <name>` | Check one helper's structure (parses, described, runnable, and each setup form in `forms/`, with its `/setup` line) without running it. Exits 1 on failure. |

### `components`: helpers from the hub

Shares helpers between agents through sycamore-hub's component registry (M54).
Needs `[hub] url` in `sycamore.toml`. A component is named `helper/<slug>` or just `<slug>`, optionally with `@<version>`. See [`components.md`](./components.md).

| Subcommand                          | What it does                                                                                                                                                                                                                                       |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `components search [query]`         | List components on the hub, optionally matching a name or slug. `--type <type>` to filter.                                                                                                                                                         |
| `components info <component>`       | Show a component and its releases.                                                                                                                                                                                                                 |
| `components releases <component>`   | Every release of a component you own, drafts and rejected ones included.                                                                                                                                                                           |
| `components list`                   | List the helpers installed here, from the hub and hand-made.                                                                                                                                                                                       |
| `components verify`                 | Check every installed component's files against its install marker.                                                                                                                                                                                |
| `components outdated`               | Ask the hub about every installed component. Changes nothing.                                                                                                                                                                                      |
| `components install <component>` ✎  | Install the latest published release, or `<component>@<version>`. `--adopt` keeps a hand-made copy if it exactly matches a published release; `--replace` moves it aside and installs. Prints the `/setup` line for each form the helper ships.    |
| `components update [component]` ✎   | Install available updates: all of them, or just one. Skips pinned and locally modified components.                                                                                                                                                 |
| `components rollback <component>` ✎ | Reinstall an earlier release from the local cache: the next lower one, or `@<version>`.                                                                                                                                                            |
| `components pin <component>` ✎      | Hold a component at its installed release.                                                                                                                                                                                                         |
| `components unpin <component>` ✎    | Let a pinned component update again.                                                                                                                                                                                                               |
| `components remove <component>` ✎   | Move an installed component out of the helpers directory. It's kept, not deleted.                                                                                                                                                                  |
| `components publish <dir>`          | Register, upload and submit a release of the component in `<dir>`. `--init` writes a starter `component.json` and stops; `--version` must match `component.json`; `--changelog <file>`; `--draft` uploads and shows the checks without submitting. |

`publish` writes to the hub, not to this node, so it isn't marked ✎.

### `doctor`: health check

`sycamore doctor [--since <version>] [--all] [--live] [--json]` checks this
agent's config and setup and says how to fix what's wrong: config permissions,
whether the daemon's config loads, unknown and retired settings (typos included),
settings added in recent versions, the model aliases, the database and its
migrations, the operator principal, memory upkeep, helper frontmatter, the
service units (including the `PATH` helpers run with), backups, attachments,
editor temp files, context TOCs and leftovers from removed subsystems. It changes nothing, and it runs even when the
config is too broken for the daemon to start. Exit status 0 with no errors, 1
with errors, 2 if it couldn't run. Run it after every upgrade. See
[`doctor.md`](./doctor.md).

### `init`: first-run provisioning

`sycamore init [-y|--yes] [--rewrite-units]` ✎ provisions `~/.sycamore/` for
first run (idempotent, safe to re-run). It runs before the config exists,
reports what it wrote vs skipped, and prints next steps (add a provider key
with `provider set-key` or by editing the TOML, `db migrate`, create your
operator principal, which also creates your contact, attach your login to it with
`contact add-id`, create the `reflections` program for the inner monologue,
start the service, enable linger, and optionally the dream timer). `--yes` skips interactive prompts (reserved for
future use).

It also installs the systemd user units, written for the install it's running
from: `ExecStart` uses the directory of the `sycamore` command you ran, and
`PATH` gains that directory and `node`'s when they're missing. An installed unit
is never overwritten. One that differs is listed, and `--rewrite-units`
replaces it, keeping the old file as `<unit>.<date>-<time>.bak`.

See [`installation.md`](./installation.md) for the full fresh-box walkthrough.
