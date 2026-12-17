# Changelog

All notable changes to Sycamore will be recorded here. The earliest entries come from the planning phase, before any code.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-17

### Added

- **Input forms.** The agent can ask for details in a form instead of the chat, and a secret field goes straight into the secret store: the agent only learns the secret's name, so a credential never reaches the conversation, the provider or memory. The chat client draws the form from a definition (a strict profile of JSON Schema and the JSON Forms layout: text, URL, email, phone, date, whole and decimal numbers, checkboxes, choices, secrets; vertical and horizontal layouts, groups, tabs and step-by-step wizards). The agent opens one with the new `form_open` tool; a person opens a helper's setup form with `/setup <helper> [name=value …]`. Helpers can ship setup forms in `forms/<name>.json`, with params for per-site secret names (`{site}_wp_user`) and the environment variable each secret fills; `sycamore helpers validate`, `components install` and `doctor` check them. Submitting starts a turn with the plain answers and the names of the secrets stored; a form's secrets are saved all or none. Every field carries a daemon-written line saying where its answer goes. A form goes to every chat client the person has open that can show forms, and closes in all of them when it's answered, cancelled or expires. Cancelling a form the person opened with `/setup` starts no turn. `[forms] enabled` (on by default) and `expiry_minutes` (60) control it. Protocol additions (still version 3): the `forms` capability, `client_hello` and its `client_hello_ack` (which lists the forms waiting), `form`, `form_submit`, `form_request` (with an optional `request_id`), `form_status` (with `turn`), `pending_forms` on `history_page`, and `request_id` on `error`. Shared test cases for the field checks, for client authors, are in `docs/sycamore-protocol/form-field-checks.json`. See `docs/forms.md`.

### Fixed

- **`sycamore init`'s first next step works as written.** It said to run `sycamore provider set-key anthropic` and paste the key, but the command refuses a key typed straight at it. It now says `cat | sycamore provider set-key anthropic`, which takes the pasted key through a pipe, and the installation guide and CLI reference say the same.
- **`sycamore doctor` lists settings added in 1.0.x.** Its "what's new" window looked back three minor versions without crossing into the previous major, so on 1.0.x it never listed anything. Early in a major it now covers the whole major.
- **`sycamore doctor` gives the right defaults for `[monologue] enabled` and `[daydream] enabled`.** It said both were off by default; both are on.
- **The sample `sycamore.toml` shows defaults.** `[chat] max_tool_rounds`, `show_program_conversations`, `show_monologue_conversations` and `[activity.mqtt] topic_prefix` showed example values (30, `true`, `true`, `"sycamore/zee"`) where the template promises defaults. They now show 20, `false`, `false` and `"sycamore"`.
- **Snapshot clean-up only deletes snapshots.** It matched any `.tgz` in the snapshots folder whose name started with the agent's, so an archive you'd put there yourself (`zee-before-upgrade.tgz`) was deleted once it was older than `snapshot_max_days`. It now matches only the names Sycamore generates.
- **Moving the secret store away cuts off access at once.** A running daemon that had already read the store kept serving its secrets after the file had gone, until a restart. It now drops them the next time a secret is looked up.
- **Nothing new starts during shutdown.** A scheduler pass already under way could claim an event or start a program after the scheduler had reported it was stopped. Shutdown now waits for that pass, and an event it had just claimed goes back in the queue.

## [1.0.4] - 2026-11-26

### Changed

- **Starting a new conversation is instant.** `new` used to fold the conversation being left into memory first, an LLM call that could take several seconds with nothing on screen, so people pressed it again. The daemon now replies at once and folds that conversation in the background, after any turn still running in it. The conversation stays open, as before.
- **`new` folds the conversation you're leaving, not one from another surface.** A client can now name the conversation it's leaving with `conversation_id`; without it, the daemon folds the most recent socket conversation. It used to pick the most recent from any surface, so a chat started in the TUI could fold an unrelated thread. Older daemons ignore the new field.
- **The nightly dream folds idle conversations.** Before reading short-term memory, the dream now folds every open conversation that has been idle for an hour or more (up to 20 a night, newest first). A thread nobody came back to used to keep its tail out of memory indefinitely.

## [1.0.3] - 2026-11-26

### Security

- **Known secrets are redacted from tool results.** An agent working through a config problem would sometimes read `sycamore.toml` and quote the API keys back, and once a key is in a tool result it's stored, sent to the provider and can reach memory. Every tool result is now checked for the secret values Sycamore knows (each `api_key`, `password`, `passphrase`, `token` and `secret` in `sycamore.toml`, the `[database] connection` password, and the secret store's values) and each is replaced with `[redacted secret: <name>]`, with a warning in the log. `shell_exec` output is redacted before it's written to its buffer files as well. Values shorter than 8 characters aren't redacted. See "Secrets in tool results" in the configuration reference.

### Fixed

- **Secrets messages point at `sycamore.toml`, not `.env`.** When the secrets store wasn't set up, `shell_exec`, `sycamore secret`, the startup warning and the startup banner all told operators to set `SECRETS_PASSPHRASE` in `.env`. Sycamore hasn't read `.env` since configuration moved to TOML, so following that advice did nothing. They now say to set `[secrets] passphrase` in `sycamore.toml`, as does the hint when the store won't decrypt.
- **Log-level and database hints name the TOML settings.** The startup summary's skipped-helpers line said to set `LOG_LEVEL=debug`, and a Postgres or MySQL setup without a connection string was told to set `DB_CONNECTION` in `.env`. Neither variable is read. They now name `[log] level` and `[database] connection` in `sycamore.toml`.
- **Failures that were silently ignored are now visible.** About sixty places caught an error and carried on without a trace. Each now handles only the failure it expected (a missing file, malformed JSON, an unknown alias) and lets anything else through, or logs what happened. For example, an unreadable short-term memory directory is now a warning in the dream's log rather than an empty dream, and an unreadable runbook is logged rather than treated as missing.

## [1.0.2] - 2026-11-23

### Security

- **`web_fetch` checks every destination when it connects.** The internal-address check ran once, on the URL the agent asked for: a public page could redirect to `169.254.169.254` or a LAN address and the fetch followed, robots.txt followed its own redirects with no check at all, and the DNS lookup the check made wasn't the one the connection used, so a host could answer differently the second time. Fetches now go through `node:http`/`node:https` with a lookup that refuses any internal answer and hands the socket the address it checked, every redirect hop is checked again before connecting, and robots.txt is held to the page's own permission (and read up to 512 KiB). Sockets are no longer pooled, since a kept-alive connection skips the lookup. "Internal" now also covers CGNAT, multicast, reserved and documentation ranges, `.home.arpa` names, and IPv6 addresses that carry an internal IPv4 one (mapped in either spelling, NAT64, 6to4); a bracketed IPv6 literal is read correctly. A per-call `max_bytes` or `timeout_seconds` can lower the operator's limits but no longer raise them.

### Fixed

- **`sycamore doctor` says when backups aren't running.** `[backup] dir` turns backups on, and a new install sets it, but nothing runs them until housekeeping takes the `backup` target or a cron job calls `sycamore backup full`, and doctor didn't mention it. A new **Backups** group reports when the last backup ran and warns once it's more than 36 hours old (or none has run), naming the steps that are missing.
- **Doctor's suggested `reflections` program points at the real prompt file.** The fix for "no monologue program is active" said `--prompt-file <templates>/daydreams/daydream-reflect.md` with a docs page beside it, which was easy to copy the wrong path from. It now prints the full path to the bundled prompt. A program prompt over the 4096-byte cap is now refused with its actual size.
- **The chat socket bounds the work and the replies it holds.** Every frame started a handler with no limit, and replies to a client that had stopped reading queued in memory without end. At most 32 messages can now run on one connection and 256 across the daemon; a message over either budget is answered at once with an error (a refused `attachment_fetch` keeps its `attachment_id`) rather than queued. A connection whose unread replies stay above 16 MiB for 30 seconds, or pass 256 MiB, is closed. `docs/sycamore-protocol/overview.md` describes both for client authors.
- **Whole-number tool settings must be whole numbers, and a bad `shell_exec` timeout no longer kills the command.** `[tools.web_fetch]` and `[tools.web_search]` accepted fractions for counts and sizes (`max_redirects = 1.5`); startup now refuses them. A `timeout_seconds` of NaN, zero or less from the agent made `shell_exec` kill the command the moment it started; it now runs with the default 30 seconds and logs a warning.
- **`POST /events` checks every field.** Only `kind` was checked: a numeric `conversation_id` reached the database query, an empty one was silently ignored, and `source` and `metadata` went into the agent's turn whatever their shape or size. The body is now parsed at the edge: `kind` and `source` are non-empty strings (trimmed, at most about 50 tokens), `conversation_id` a non-empty string, and `metadata` a JSON object of at most about 2000 tokens. Anything else gets a 400 saying which field, and nothing is queued.
- **A helper install stopped mid-swap is repaired.** Installing a component moves the old copy out and then moves the new one in, and a crash between the two left no helper at all. Every `sycamore components` command, and the nightly `components` housekeeping target, now checks for that first: it finishes the install when the new copy is complete, or puts the old copy back, and removes the leftovers.
- **A backup restore compares content, not just size and time.** `backup_restore` skipped a file as "already identical" when its size and modification time matched the backup, which a file rewritten to the same length with its old time also does. It now compares the bytes, and `backup_search` reports "same as live" only when they match.
- **Install paths with spaces or `%` make working units.** `sycamore init` wrote the install's paths into the systemd units as they were, so a bin directory with a space split `ExecStart` in two, and a `%` was read as a specifier. Paths are now written in unit syntax (quoted when they need it, `%` doubled), and ordinary paths render exactly as before, so existing units aren't reported as different. Checked against `systemd-analyze verify`, which also showed that systemd won't run a program from a path holding a quote, a backslash or a control character, so init now refuses those with a clear message instead of writing a unit that can't start. `sycamore-podman create` escapes the SSH identity path and login in the client's TOML, and refuses a line break.
- **A dream that applies only part of its reply no longer loses the rest.** The dream deleted its short-term input whenever any one output was written, so a bio update it couldn't file (no bio file, or a name matching more than one contact) or change events that failed to record were lost along with the input. Change events are now recorded before anything else is written, and a failure stops the dream with nothing written and short-term kept. Bio updates that can't be filed go in that night's long-term file under `## Bio updates not filed`, with the reason, and `sycamore memory dream` lists them. A reply whose only output is an unfiled bio update now retires its input too, instead of retrying it every night.
- **Podman backups and restores fail safe.** `sycamore-podman backup` wrote its exports with no restrictive umask and set 0600 only afterwards, left half a set on a failed export, and skipped restarting the agent. It now writes under `umask 077` into a private staging directory, publishes the two files only once both are checked, and always restarts an agent that was running. `restore` deleted both volumes before importing either; it now checks both archives first, saves the current volumes under `~/.local/state/sycamore-podman/`, and puts them back and restarts the agent if an import fails. Both commands have tests against stub `podman` and `systemctl`.

## [1.0.1] - 2026-11-22

### Fixed

- **Database passwords stay out of `ps`.** `database backup` and `restore` passed the Postgres connection URL, password included, to `pg_dump` and `psql` as an argument, and the MySQL password as `-p<password>`, so any user on the host could read it with `ps`. The password now goes in `PGPASSWORD` or `MYSQL_PWD`. It's also decoded from the URL first, so a password with punctuation in it works. Restore has tests for both clients against stub binaries.
- **Install steps include the monologue program.** `sycamore init` lists creating a `reflections` program for the inner monologue, and doctor warns without one, but `docs/installation.md` skipped the step. It's now step 8. Init also stops suggesting `npm run dev`, which only works in a source checkout.
- **`--json` output is only JSON.** Log lines at `info` and `debug` went to stdout, so `sycamore principal create --json` printed "self-contact created" ahead of its JSON and a script parsing it failed. Any command run with `--json` now sends every log line to stderr.
- **The operator principal is the first real one, in a stable order.** `sycamore program create` without `--owner`, and the daemon's fixed operator identity (the scheduler default and the socket fallback), took the first row of `principals` in production, in no defined order. On a node that had started in dev mode that was the `Developer` seed, so programs created from the CLI went to a principal the agent never sees. Both now take the earliest-created `user` principal that isn't the seed, then any other real principal, then the seed, which is what `sycamore doctor` already reports. On a node holding the seed, the daemon's operator moves from `Developer` to the real operator.

## [1.0.0] - 2026-11-22

### Changed

- **Published on npm and GitHub.** `npm install -g --allow-scripts=peercred @headwall/sycamore` installs from the public registry, and the source lives at https://github.com/headwalluk/sycamore. `docs/installation.md` drops its pre-release notes and keeps the tarball install as an option, and `docs/podman.md` clones from GitHub.

### Fixed

- **Podman chat keys forward the socket and nothing else.** The authorised-key line (`restrict,port-forwarding,permitlisten="127.0.0.1:1"`) is meant for socket forwarding, but `port-forwarding` re-enables TCP forwarding as well, and `permitlisten` only limits remote listeners. So a chat key could also open TCP connections from inside the container. The container's sshd now sets `AllowTcpForwarding no` and `AllowStreamLocalForwarding local`, and also turns off agent forwarding and tunnels. `docs/podman.md` explains the settings, and that a bare-metal host using the same key line needs them in its own sshd config.
- **`sycamore database restore` on PostgreSQL no longer goes through a shell.** The connection string was put into a shell command inside double quotes, which doesn't stop `$`, backticks or `\` being interpreted, so a valid connection string could reach `psql` changed. It's now passed to `psql` as an argument, with no shell, and a failure reports psql's own error.
- **Patched dependency advisories.** `fastify` 5.12.8, `fast-uri` 3.1.9 and 4.2.3, and `ip-address` 10.7.6 (through `mqtt`). `npm audit --omit=dev` is clean.
- **The packaging tests run on npm 12.** npm 12 prints `npm pack --json` as an object keyed by package name rather than an array, so the packaging suite failed before its first test. It now reads either shape.
- **`npm pack` refuses to pack uncommitted work.** The build compiles `src/` from disk, not from the commit, so a tarball packed with uncommitted or untracked changes shipped them while `sycamore --version` reported the committed version. `prepack` now stops when anything that reaches the tarball differs from the last commit, and names the files. Notes and scratch files outside the package don't count, a `--dry-run` only warns, and a tree that isn't a git checkout (the Podman build packs a `git archive` export) packs as it is. `SYCAMORE_PACK_ALLOW_DIRTY=1` packs work in progress on purpose.
- **`sycamore doctor` checks the agent's avatar.** The daemon loads `[profile].avatar` at startup and refuses to start if the file is missing or isn't an acceptable image, but doctor's "would the daemon start?" check only loads the config, which resolves the path without opening the file. So an agent whose TOML named an `avatar.webp` that was never created passed doctor and then failed to start. The Identity group now loads the avatar with the daemon's own loader and reports an error naming the file and the problem (missing, too big, not square, outside 64 to 1024 pixels, or not PNG, JPEG or WebP), with the fix. The path is resolved by the same function the daemon uses, so the two always look for the same file.
- **`sycamore init` writes the systemd units for the install it runs from.** The units in `systemd/` were copied as they are, with `ExecStart=%h/.local/bin/…`, so a system-wide install (`npm install -g` as root, with the commands in `/usr/local/bin`) got units pointing at nothing, and an nvm install got a `PATH` without `node` on it. Init now writes `ExecStart` from the directory of the `sycamore` command it was run as, and adds that directory and `node`'s to the units' `PATH` when they're missing. The common user-prefix install gets exactly the units it got before. A unit already installed is still never overwritten: if it differs from what init would write, init lists it, and the new `sycamore init --rewrite-units` replaces it, keeping the old file as `<unit>.<date>-<time>.bak`. That's also the fix for units from before v0.63.0, which lack `~/.local/bin` and used to need a drop-in for each of the three services.

- **`sycamore --help` lists `init`, `doctor` and `provider`.** `bin/sycamore` hands those three to their own config-free entries before the full CLI loads, so the full CLI's help never mentioned them, although `init` is the first thing an operator runs. They're now listed with the same descriptions their own `--help` shows. `apikey` now says what its keys are for: the HTTP listener, which is off by default.

### Added

- **Run agents in rootless Podman, one per container.** `contrib/podman/sycamore-podman` builds an image from a git ref (`build`), sets up an agent in one go (`create`: it asks for a name, an Anthropic key and optionally an OpenRouter key, your SSH key, your name and a port), and runs, upgrades, backs up and removes agents. The image is the official Node image on Debian trixie (Node at an exact version) with Sycamore installed system-wide, systemd as PID 1 and sshd; it holds nothing about any agent. Each agent is a Quadlet `systemctl --user` service with two volumes: its home, and its SSH host key, so it survives upgrades. Users are recreated on every boot with fixed uids (agent 2000, you 3000), and you connect as yourself inside the container with today's restricted SSH key, so `SO_PEERCRED` identity works unchanged. `create` also adds the host key to your `known_hosts`, builds `sycamore-tui` in a throwaway Go container, and adds the agent to the client's config. See `docs/podman.md`.
- **`sycamore provider set-key` puts an API key into `sycamore.toml` without an editor.** `sycamore provider set-key anthropic` (or `openrouter`) reads the key from `--from-file <path>` or stdin, never an argument, so it stays out of shell history and process listings, and never prints it, errors included. It adds a `[providers.<name>]` table at the end of the file, or the `api_key` line to a table that's there; a key that's already set needs `--replace`. The file's comments are kept, the result must parse and hold the new key before anything is written, and the file is replaced atomically at mode 0600. Like `init` and `doctor`, it runs without loading the config. It's how the Podman setup hands over the keys you give it, and init's next steps now suggest it.
- **`scripts/bootstrap.sh` gets a fresh machine ready for Podman.** It checks for Podman 4.4 or newer, its rootless helpers, git, your `/etc/subuid` and `/etc/subgid` ranges and a working `podman info`, and on apt systems offers to install the missing packages through `sudo` (showing the command first; `--check` changes nothing, `--yes` doesn't ask). It reports Node too, suggesting nvm or NodeSource when it's missing or older than Sycamore's minimum, but never installs it: the Podman route doesn't need Node on the host.
- **`sycamore doctor` checks the systemd services.** A new **Service** group asks systemd what it will actually run for the daemon, dream and housekeeping services, drop-ins included, and reports a missing `ExecStart` command, a `PATH` that can't find `node`, and a `PATH` that leaves out `~/.local/bin` or the `sycamore` commands. Each points at `sycamore init --rewrite-units`.

### Removed

- **`scripts/import-from-openclaw.sh`, `ecosystem.config.js.example` and the brand assets.** The OpenClaw import script was a one-off migration and still pointed at `sycamore chat`, removed in v0.70.0. The PM2 example predates the systemd units, which are the supported way to run the daemon. The brand kit and logo files weren't used by anything; branding belongs to the website. `assets/sycamore-favicon.png` stays, as the stock avatar `sycamore init` provisions.

### Changed

- **The Podman tooling builds the terminal client from GitHub.** `sycamore-podman create` clones `sycamore-tui` from `https://github.com/headwalluk/sycamore-client.git` unless `--client-repo` says otherwise.

## [0.71.2] - 2026-11-16

### Changed

- **Agents prefer a coding agent for building code.** The always-on "Authoring helpers" guidance told the agent to write a new helper itself with `file_write` and leave `chmod +x` to the operator, and pointed at a `docs/helpers.md` that doesn't exist. It now says that for anything more than a short, read-only script for its own use, the preferred route is a proper coding agent, through a helper such as `coding` when one is installed: write a brief, let the coding agent build and test it, then check the work before reporting back. New work goes in a work folder such as `~/work/<slug>/` and reaches `~/helpers/` only once the operator approves it. The helper standard is now pointed at `helper-runbook.md` in the bundled docs.
- **Scripted programs can hand the script to a coding agent.** Step 2 of `programs/scripted-programs.md` now says to use a coding-agent helper when there is one, with the approved version from step 1 as most of the brief and made-up sample data in place of the real thing.

### Added

- **`scripts/opencode-update.sh`** installs an OpenCode release for every agent on a host, for the `coding` helper. Each version goes in `/usr/local/lib/opencode/<version>/` and `/usr/local/bin/opencode` points at the one in use, so rolling back is one `ln`. It runs OpenCode's official installer into a throwaway home and checks the binary reports the version asked for. Run it as a user who can `sudo`; with no argument it installs the latest release.

## [0.71.1] - 2026-11-14

### Fixed

- **`/park` waits for a turn that's still running.** 0.71.0 made each conversation run one turn at a time and had `finalize` and the drain on `new` wait their turn, but `/park` was missed. A park sent mid-turn (from another tab, or during a long tool call) could fold the conversation into memory without that turn. It now waits for the turn to finish first.

## [0.71.0] - 2026-11-14

Hardening from the external code review of 0.70.3, ahead of 1.0.0.

**Upgrading:** Sycamore now needs **Node 24.21 or newer** (the current LTS); upgrade Node on the host first (NodeSource `setup_24.x`), then reinstall Sycamore with `npm install -g --allow-scripts=peercred …` so its native modules are rebuilt for it. The daemon now refuses to start unless `/var/sycamore` has the sticky bit. Before installing, as root: `chmod 3775 /var/sycamore`. `sycamore doctor` reports it too. `/dream` over the socket now needs your login in the new `[chat] operators` list (`operators = ["paul"]`); until it's set, nobody can dream from chat, and `sycamore memory dream` still works from the shell. Settings in `[scheduler]`, `[tools]`, `[directories]` and `[memory]` are now checked at startup, so a value that used to be silently accepted (a zero, a negative, a string where a number goes) now stops the daemon with an error naming it. Run `sycamore doctor` after installing; it reports the same errors.

### Fixed

- **Install with `--allow-scripts=peercred`.** npm is moving to running a dependency's install script only once it's approved; npm 11.21 already warns. `peercred` (which identifies who is on the chat socket) compiles on install and has no prebuilt binaries, so an install that skipped it would leave a daemon that can't authenticate anyone. The install docs now use `npm install -g --allow-scripts=peercred …`, and a checkout's `package.json` approves `peercred`, `better-sqlite3` and `esbuild` by version.
- **Node 24.21 is now the minimum.** The floor was 22.12, but on Node 22 before 22.18 `npm test` couldn't load the database migrations (TypeScript files) without a loader flag, and 56 test files failed. Node 24 strips TypeScript types by default, so the standard test command works as documented. `@types/node` moves to 24 to match. A `file_read` test that assumed `~/.sycamore` existed now uses the home directory itself. Found by the external code review (Q02).
- **Two secret writes at once no longer lose one.** The encrypted secret store loaded, changed and rewrote the whole file with no lock, so a `sycamore secret set` from the shell while the agent stored a secret could silently drop one of them, although both reported success. Each change now takes a lock beside the store (`secrets.enc.lock`), reloads the file, applies the change and writes it. Found by the external code review (D03).
- **Bad `[scheduler]`, `[tools]`, `[directories]` and `[memory]` values stop startup.** These sections reached the code by cast alone, so `max_concurrent_runs = 0` started a daemon that never ran anything scheduled, and a negative `fallback_tick_seconds` reached the timer. Each value is now checked for type and range when the config loads, with an error naming the key. Found by the external code review (Q01).
- **Remote calls can no longer hang for ever.** An MCP server's timeout only covered the response headers: one that sent headers and then stalled held the tool call open indefinitely, and at startup held up MCP discovery with it. The timeout now covers reading the whole reply, and a reply over 8 MiB is refused. Local (Ollama) and OpenRouter model calls had no deadline of their own; they now give up after ten minutes (model lists after 30 seconds), like the Anthropic SDK. Found by the external code review (R04).
- **`/dream` is for operators only.** Every socket connection was treated as the operator, so anyone who could chat (Sam on Robin, or a client on their own agent) could run memory consolidation for the whole agent at the operator's cost, through `/dream` or the `dream` protocol message. The new `[chat] operators` setting lists the logins allowed; everyone else is refused.
- **A program run cut off at `max_tokens` is recorded as failed, and every run keeps a summary.** A run whose reply hit the output limit was recorded as `ok` even though the call it was writing never ran: Coop's research and blog programs wrote nothing for six days while `program runs` showed all green. Such a run is now `failed`, with an error naming what was lost ("Cut off at max_tokens (2048) partway through `file_write`; that call wasn't run."). Every run now stores its final reply, shortened, as its summary, and a program's cut-off notice no longer asks a question nobody will see; it asks the model to say what wasn't done, which becomes that summary.
- **A failed trigger claim no longer uses up a scheduler slot.** The scheduler counted a trigger as running before marking it `processing` in the database; if that write failed, the slot was never given back. Enough brief database errors and it would stop dispatching anything until a restart. It now claims first (only if the trigger is still pending) and counts after. A program whose run finished but couldn't be recorded still stays locked until restart, on purpose, so it can't run and bill again every tick; that's now logged as such. Found by the external code review (R05).
- **An event runs its tools as the conversation's owner.** The trigger runner handed every tool the node operator's principal, so an event in another principal's conversation looked up, changed and created programs as the operator. Tools now get the principal that owns the conversation, as they already did for chat over the socket. Found by the external code review (S03).
- **A tool the request didn't offer can no longer run.** The dispatcher looked a tool call up in the whole registry, which holds disabled tools, tools a program excludes (including the self-replicating ones) and `note_to_self` for the monologue. A model that named one anyway, from old history or by guessing, had it run. Now a turn runs only the tools its request offered; anything else gets a tool error. Found by the external code review (S04).
- **A running dream or housekeeping pass keeps its lock however long it takes.** Housekeeping and backups took over the memory lock once it was 30 minutes old, on age alone, so a slow dream (a hung provider call, a big night) could have a second writer start on `core.md` and the bios underneath it. A lock is now reclaimed only when it's old _and_ the process that took it has exited, and two waiters reclaiming at once can no longer delete each other's fresh lock. The dream's lockfile now records its holder and PID like the others. Found by the external code review (D02).
- **Memory is no longer consumed from a cut-off reply.** If the dream's reply hit its output limit after one valid section, the dream wrote that part and deleted every short-term file, including what the reply never reached. It also deleted them when its only output was a bio for a contact it couldn't find, which wrote nothing. Consolidation and finalising advanced the watermark over every turn even when the summary was cut off. Now a cut-off reply writes nothing and keeps its input (logged as a warning), and the dream clears short-term only after it has actually written something. Found by the external code review (D01).
- **Shutdown waits for running chat turns.** Stopping the daemon closed the socket and the database while a chat turn or its post-turn upkeep was still running, so the turn could act (run a command, send something) and then fail to record it. Shutdown now stops taking work, lets running chat turns, scheduled work and upkeep finish within `[scheduler] shutdown_grace_seconds`, and only then closes the database. Messages that arrive meanwhile get "The agent is shutting down.", and the last reply is delivered before the connection closes. A second signal no longer starts a second shutdown. Found by the external code review (R03).
- **One turn at a time per conversation.** Two clients on the same conversation (the web and the TUI, say), or a client and a queued event, could run turns in it at the same moment: each built its context without the other, their tools could interleave, and the second to finish could fail on a duplicate sequence number. Turns, finalising and the finalise on `new` now take the conversation in turn, shared between the socket and the scheduler. Up to four chat messages can wait behind a running turn; beyond that the client gets "This conversation is busy". Found by the external code review (R01).
- **A chat turn that fails is recorded as failed.** When a socket chat failed after its turn was created (a provider error, say), the turn was left in flight until the next restart. The scheduler treated the conversation as busy all that time, so queued events for it waited. The turn is now closed with the error. Found by the external code review (R02).
- **One agent can no longer remove another agent's chat socket.** `/var/sycamore` is writable by every agent in the `sycamore` group, and without the sticky bit any of them could unlink another agent's socket and bind its own in its place. The directory is now `3775` and the daemon checks for it. Found by the external code review (S01).
- **A second daemon for the same agent refuses to start** instead of deleting the running daemon's socket. At startup the daemon used to unlink whatever was at its socket path and then mark every in-flight turn, trigger and program as abandoned. It now checks the path first, before any recovery: a stale socket from a crash is removed as before, but a live daemon, another user's socket or a file that isn't a socket stops startup with an error saying which. Startup failures before the server starts are now logged through the project logger too.

- **A malformed socket message can no longer crash the daemon.** A connected client that sent valid JSON of the wrong shape (`null`, a number, or a `chat` whose `message` was a number) made the handler throw outside any catch, and Node ends the process on an unhandled rejection. Every message is now checked before it's dispatched: the client gets an error naming the problem (`"chat: message must be a string"`) and the connection carries on. Found by the external code review (S02).

## [0.70.3] - 2026-11-12

### Fixed

- A vision model no longer looks text-only when its provider's model list failed. The model catalogue is built once per daemon, and if a provider's `listModels` failed at that moment (at boot, before the network was up, say), every model it serves was missing until the next restart. Image tools read "missing" as text-only, so `file_read` refused every image with VISION_REQUIRED. Wren told people for days that it couldn't see images, then kept saying it after a restart had fixed things. Now a model missing from the catalogue falls back to the operator override and the family defaults (logged once per model), and a build with a failed provider is retried after five minutes. VISION_REQUIRED's message also says it applies to this request only and to try again next time, so the agent doesn't take it as a lasting fact about itself.

## [0.70.2] - 2026-11-12

### Changed

- New bundled doc, `docs/programs/scripted-programs.md`: how an agent turns an approved report or job into a program that runs reliably. The work goes in a script in the project folder with a dry run, a completeness check and a failure email to a named person, tested against the approved version, and the program prompt only runs it. `program_create`'s `safety.md` now carries the short version and points to the doc, so every agent sees it when creating a program. Prompted by a client trial, where scheduled reports written as step-by-step prompts broke silently when the shop's sign-in changed.

## [0.70.1] - 2026-10-31

### Fixed

- **An agent now says straight away when a reply is cut off at `max_tokens`.** A reply that hit the limit while writing a tool call (typically a `file_write` of a whole long document) had the call quietly dropped, and one that ran out while still thinking just ended the turn with nothing. Either way the agent didn't know: it would say "I'll write it now", write nothing, and do the same next turn. Now it gets one more call (with minimal thinking), told what was cut off and that nothing ran, and the turn ends with its own explanation and a suggestion for doing the work in smaller pieces. If that call fails, a fixed explanation is used. Thinking counts towards `max_tokens` too, which is why Sonnet 5.5 (high effort by default) runs out sooner than Haiku on the same job.
- **`file_write`'s safety notes say to write long files in sections:** over about 20 KB, overwrite with the first section and append the rest, or split into several files.

## [0.70.0] - 2026-10-31

**Upgrading:** `sycamore chat` has been removed; use the TUI or sycamore-web. The inner monologue and the daydream timer are now on by default. An agent whose `sycamore.toml` doesn't mention `[monologue] enabled` or `[daydream] enabled` will start offering `note_to_self` and running daydream programs after the upgrade. Set either to `false` to keep it off. Run `sycamore doctor` to check the agent has a monologue program to read its notes.

### Changed

- **The inner monologue and the daydream timer are on by default.** `note_to_self` has proved its worth on every agent, so a new agent gets it without opting in. The notes are only read by a monologue program, so `sycamore init`'s next steps now include the command for a "reflections" program on the daydream schedule, using `templates/daydreams/daydream-reflect.md`. A reflection run with no notes waiting is skipped for free, and `[daydream] max_per_day` still caps the cost.
- **A new agent's `SOUL.md` starts with what four agents had to learn.** The template now covers how to work (check before stating a fact, give sources and say how much was read, correct yourself, read a helper's README first, ask for a missing tool rather than work round it), how to talk (lead with the answer, no em-dashes), projects and uploads, email (HTML with a signature, a dry run is not a send, only `"sent": true` counts), and the team noticeboard and notes to self when those tools exist. The sections only the operator can fill in (who the agent works with, what it's for, its environment, its addresses) are marked, and `sycamore doctor` warns until they're done.
- **The `core.md` template describes core as it works now:** new facts arrive under Unfiled, housekeeping files them within a budget, and `<!-- keep -->` sections stay. The old text said core was never trimmed, and asked the operator to delete a placeholder nobody deleted.
- **The README is now a short front page:** what Sycamore is and who it's for, then links into `docs/`. The release-by-release history and the quick start are gone. The history is in this changelog, and setup is in [`docs/installation.md`](docs/installation.md).

### Removed

- **`sycamore chat`.** The built-in terminal chat client is gone. Chat with an agent from the Go TUI (`sycamore-client`) or sycamore-web, which both use the same chat socket. The chat engine and the socket protocol are unchanged, so neither client is affected.

### Added

- **`sycamore doctor` checks that something reads the agent's notes.** With the monologue on, it warns when no monologue program is active, or when the only ones run on the daydream schedule with the daydream timer off.
- **Training manuals** (`docs/training/`): one per kind of work, for an operator to give a new agent during onboarding. Each covers the helpers needed, the ground rules, recipes and a checklist of tests to run together. The first two are for helping a team with a WooCommerce shop, and for an agent with its own email address.

## [0.69.2] - 2026-10-25

**Upgrading:** nothing to do.

### Fixed

- **The dream's writes can now be undone.** The dream appends to `core.md` and to contact bios, but unlike housekeeping it never took a vault snapshot first, so a bad dream had no earlier version to roll back to. It now snapshots each of those files before writing, all stamped with the same time, so `sycamore vault restore <file> <when>` undoes a whole run file by file. The long-term notes it writes go in a new file each night and need no snapshot: delete the file to undo them.

## [0.69.1] - 2026-10-20

**Upgrading:** nothing to do.

### Fixed

- **`shell_exec` no longer leaves processes running after a timeout.** On a timeout it killed only the `bash` it started, so anything that `bash` had started (a helper's Python, a browser it launched) carried on in the background. Each command now runs in its own process group, and a timeout stops the whole group: SIGTERM first, then SIGKILL two seconds later for anything still there. A command whose output runs past the 1 MiB limit is stopped the same way. Something deliberately started in the background with its output redirected (`nohup … > log &`) still keeps running when the command finishes normally.

## [0.69.0] - 2026-10-20

**Upgrading:** nothing to do. A new `attachments` table is created at startup, and attachments stay off until `[attachments] enabled = true` (see `docs/attachments.md`).

### Added

- **The agent can attach files to its chat replies (M59).** Turn it on with `[attachments] enabled = true`. The agent gets a `chat_attach` tool. It copies the file into `<data>/attachments/<conversation-id>/`, and the reply lists it with its name, type and size, so the person can download it from the chat. sycamore-web shows images inline. Until now the only way to get a file out of an agent was to ask it to email it, and not every agent should have outbound email. Only extensions in `[attachments] extensions` can be attached (images, spreadsheets, Markdown, text, JSON, PDF and zip by default), each sent with one fixed MIME type. Files under `~/.sycamore/`, the data directory or `~/.ssh/` are refused, and so is anything outside a live chat. Copies are kept for `retention_days` (7), pruned at startup and daily, and left out of backups. The chat socket gains an `attachments` capability, `attachments` on `response` and `history_page` records, and an `attachment_fetch` message answered by `attachment_data`. See `docs/sycamore-protocol/`.
- **`sycamore attachments prune`** deletes expired copies by hand.
- **`sycamore doctor` checks the attachment store.** It warns about copies more than a day past their retention (the daily prune isn't running), copies left behind with attachments switched off, files with no record, and records whose copy has gone early.

### Changed

- An `error` that answers an `attachment_fetch` carries the `attachment_id`, including the "Conversation not found" refusal, so a client with several fetches in flight can tell which failed.

## [0.68.2] - 2026-10-17

**Upgrading:** nothing to do. Run `sycamore doctor` once after the daemon restarts; the new Context TOCs group should be all ticks.

### Added

- **`sycamore doctor` checks the size of every injected TOC.** A new Context TOCs group measures each `TOC.md` that goes into every request (Sycamore's own docs index, then `[context_toc] dirs`) against `max_tokens_per_toc`, the same way the daemon does. One that's over is truncated in every request, and until now the only sign was a `context_toc` warning per request in the log. Doctor names the file, its size and a budget that would fit.

### Fixed

- **The agent sees the whole docs index again.** Sycamore's own `docs/TOC.md` had grown to about 2,150 estimated tokens, over the 2,000-token budget for an injected TOC, so every request had the end cut off: the MCP, activity-signals and client-protocol entries, plus a marker telling the agent to trim a file it doesn't own. The index is shorter now, and a test fails if the shipped TOC goes over the default budget again.

## [0.68.1] - 2026-10-15

**Upgrading:** nothing to do. Run `sycamore doctor` once to see whether `SOUL.md` still has template placeholders.

### Added

- **`sycamore doctor` finds placeholders left in `SOUL.md`.** The template's Environment and Standing instructions sections say "Edit this section" and give an example host and rules. Left in, the agent reads the example as fact. The Identity group now warns about each placeholder, with its line and section, and says so plainly when `SOUL.md` is still the stock template (as Zee's was for five months). The daemon logs the same warning at every start until it's fixed.

### Fixed

- **Ctrl-C no longer leaves the memory lock behind.** Interrupting `sycamore housekeeping`, a backup or a hand-run `sycamore memory dream` skipped the code that removes `dream.lock`. Housekeeping could then wait up to 30 minutes for it to go stale, and the dream refused to run at all until the file was deleted by hand. A lock is now released on SIGINT, SIGTERM or SIGHUP, and on any exit, and the process still exits as the signal says.
- **The dream no longer loses bio updates headed with a first name.** It wrote facts about Paul under `### Paul`, looked for `paul.md`, missed `paul-faulkner.md` and dropped them with a warning. A heading now matches a contact's full name or slug first, then a first name when only one contact has it, and uses the contact's own bio file. A first name two contacts share is skipped with a warning naming both.

## [0.68.0] - 2026-10-15

**Upgrading:** nothing to do. Tool results gain new fields beside the existing ones, so the first request after the upgrade misses the prompt cache once (the tool descriptions changed).

### Added

- **Tool results give times in local and relative form** (M58). Robin told Sam a queue-drain program hadn't run for an hour when it had run a minute earlier: `program_show` returned UTC, the host was on BST, and the model got the arithmetic wrong. Every UTC time a tool returns now has two more fields beside it: the host's local time (`last_run_local: "Thu 2026-10-15 09:58 BST"`) and a relative one (`last_run_relative: "1 minute ago"`, `next_run_relative: "in 4 minutes"`). Each result also has `as_of`, the local time of the call, so a result read later in the conversation can be dated. The UTC fields are unchanged. This covers the program tools, `secret_get`, `secret_list` and `file_list`; `web_fetch` and `web_search` gain `fetched_local`.
- **A program's next run says when it's late.** A next run in the past reads `running now` while a run is in progress, `due now` for up to two minutes, then `overdue by 6 minutes`. `program_list` and `program_show` also return `running_since`, and `program_list` returns the last run, which its description already promised. `program_update` returns the next run after the change.

### Changed

- `sycamore program show`, `contact show`, `conversation show`, `principal show` and `trigger show` print times in local time with the relative time in brackets, instead of raw UTC. `sycamore program list` gave every future next run as "in the future"; it now says "in 4 minutes", or "overdue by 6 minutes".

### Fixed

- `contact_note_add` dated a note with the UTC date, so a note added just after midnight in summer got the previous day's date. It uses the local date now.

## [0.67.1] - 2026-10-14

### Added

- **The agent knows which model it's running on.** A new system block names the model, provider and alias ("You are running on `claude-opus-5-5` from the `anthropic` provider, through the `chat` alias"), in chats, scheduled triggers and program runs, so the agent can answer "which model is this chat on?" without guessing. It changes only when the model does, so prompt caching is unaffected.

## [0.67.0] - 2026-10-14

### Added

- **A `tempfiles` housekeeping target** that deletes the backup (`SOUL.md~`) and auto-save (`#core.md#`) files an editor leaves in `~/.sycamore`, memory, the address book and helpers, once they're a day old (`[housekeeping] tempfiles_retention_hours`, default 24). It never looks in the data directory, follows a symlink or deletes anything but a regular file, and logs each file it deletes. Opt in by adding `"tempfiles"` to `[housekeeping] targets`; `sycamore housekeeping --target tempfiles --dry-run` lists what it would delete.
- **`sycamore doctor` reports editor leftovers** in a new group, and says when the `tempfiles` target is off. A copy of `sycamore.toml` (such as `sycamore.toml~`) that other users can read is an error: it holds the same keys as the real file, which the daemon won't start without being 0600.

## [0.66.0] - 2026-10-14

**Upgrading:** run `sycamore doctor` after installing. It changes nothing, and lists anything in your `sycamore.toml` that's misspelt, retired or does nothing, plus the settings added in recent versions that you haven't set.

### Added

- **`sycamore doctor`** (M57): one read-only command that checks an agent and says how to fix what's wrong. It looks at the config file's permissions, whether it parses and whether the daemon would start with it; unknown settings with a "did you mean" (older sections ignore a typo silently, so this is the only place one shows up), retired and unused settings, and the settings added in the last three minor versions that you haven't set (`--since`, `--all`); Node and the model aliases (`--live` sends one real request per provider); the database's migrations and who can read it; the operator principal and the chat socket; the dream and housekeeping timers and housekeeping's targets, a stale `dream.lock` and failed change events; helper frontmatter; and leftovers from removed subsystems such as WhatsApp. It runs from its own entry point and checks the daemon's startup in a separate process, so it still gives a full report when the config is too broken for the daemon to start. `--json` for scripts. See `docs/doctor.md`.

### Changed

- `templates/sycamore-sample.toml` now documents every setting Sycamore reads, including ones it read without saying: `[memory.consolidation] min_keep_turns`, `[chat] auto_title_after_turns` and `auto_title_model`, four `[scheduler]` settings, alias `top_p` and `stop_sequences`, per-model `context_tokens` and `modalities`, and the rest of `[directories]`. It no longer suggests settings that do nothing: `[memory.short_term]`, `[memory.dream]`, `[memory.long_term] max_size_kb`, `[memory.consolidation] idle_timeout_minutes` and `[capture] iterations`. They're still accepted, and `doctor` flags them.

## [0.65.0] - 2026-10-14

**Upgrading:** nothing to do. A new `memory_changes` table is created at startup, and change events start with the next dream. To clear an agent's existing backlog, run `sycamore memory changes scan ~/.sycamore/memory/long-term/*-dream.md`, check `sycamore memory changes apply --dry-run`, then `apply`.

### Added

- **Memory forgets what stopped being true** (M56). The dream now lists change events: a tool removed, a device retired, something replaced or moved, each with a date and search terms. At the end of the same dream a change sweep finds the lines in `core.md`, long-term memory and bios that mention each one, and has the model return a short list of line edits, which Sycamore checks and applies. Untrue parts are trimmed, history that still matters goes into the past tense, and notes about something that's gone are deleted; every other line is left exactly as it was. Every changed file is snapshotted to the vault. `SOUL.md` and `SAFETY.md` are never edited, only flagged. New commands: `sycamore memory changes` (list), `scan` (find events in existing notes) and `apply [--dry-run]`. See `docs/memory.md`.

### Fixed

- **OpenRouter reasoning models no longer run away on housekeeping calls.** Calls that ask for minimal thinking now send `reasoning: { effort: "low" }` to non-Claude models on OpenRouter. On Gemini 3.8 Flash a memory fix call went from 8,503 reasoning tokens and 50 seconds to none and 4 seconds, with the same result; before, some calls ran out of output budget and failed. Claude models routed through OpenRouter are unchanged.

## [0.64.0] - 2026-10-12

**Upgrading:** nothing to do. A new `uploads` table is created at startup, and uploads stay off until `[uploads] enabled = true`. Turning them on needs ClamAV on the host, or `scan = "off"` (see `docs/uploads.md`).

### Added

- People chatting in sycamore-web can send the agent a file (M55). Turn it on with `[uploads] enabled = true`. The daemon checks the type and size (10 MiB by default), scans the file with ClamAV and saves it in the agent's `~/Downloads/`, never overwriting anything. Until the agent has filed it, the person's messages in that conversation carry a short note telling the agent the file is waiting and to file it or ask about it, not guess. The chat socket gains an `upload` message, an `upload_saved` reply and an `upload` capability, with the limits in `welcome.agent.uploads`. With uploads on, the daemon won't start if the scanner is missing; `scan = "off"` has to be set explicitly. See `docs/configuration-reference.md` and `docs/sycamore-protocol/`.
- Four example daydream prompts in `templates/daydreams/`: reflect on the day's notes, check the team noticeboard, read two or three BBC or Wired stories about agentic AI, and work through a backlog one job at a time. `docs/programs/daydream.md` says what each needs and how to create a program from one.

### Fixed

- The chat socket now caps the length of a line it receives (4 MiB, more with uploads on). Before, it buffered a line without limit until its newline arrived. It also decodes UTF-8 across reads, so a character split between two reads no longer arrives garbled.
- The systemd units that `sycamore init` installs (`sycamore.service`, `sycamore-dream.service`, `sycamore-housekeeping.service`) now set `Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:%h/.local/bin`. Before, systemd's default PATH left out `~/.local/bin`, so a helper run through `shell_exec` couldn't find commands installed with `npm install -g` into the agent's own prefix, though they worked in a terminal. `init` never overwrites a unit that's already there, so existing agents need the line added by hand (or with `systemctl --user edit sycamore`), followed by `systemctl --user daemon-reload` and a restart.

## [0.63.0] - 2026-10-11

**Upgrading:** WhatsApp support is gone. Before starting this version, delete `[gateways.whatsapp]` (and `[gateways.whatsapp.inter_agent]`) from `sycamore.toml`, and take `whatsapp_send` and `whatsapp_fetch` out of `[tools].enabled`. Either one left in stops the daemon at startup with a message naming it. The paired session under `<data>/whatsapp/` and received images under `~/Pictures/WhatsApp/` are no longer used; delete them when you're ready.

**Upgrading:** Sycamore now needs Node.js 22.12 or newer (commander 15 requires it).

**Upgrading:** the HTTP listener is now off by default. If anything posts to `POST /events`, add `[http] enabled = true`.

### Added

- **`file_read` can look at images.** On a vision-capable model, a JPEG, PNG, WebP or GIF comes back as a picture the agent can see, scaled to 2000px on the longest edge. On a text-only model the call fails with `VISION_REQUIRED` and tells the agent it hasn't seen the image, so it doesn't describe one it can't see. Text and other binary files read as before.

### Fixed

- **Images returned by tools reach the model.** The tool loop ignored a tool's image blocks and sent only its text metadata, so helpers using the `_sycamore_content` envelope and MCP tools returning images never actually showed the model a picture. Images sent with a chat message were not affected.

### Removed

- **WhatsApp.** The gateway (Baileys), the `whatsapp_send` and `whatsapp_fetch` tools, the `sycamore whatsapp` commands, `sycamore conversation reset-agent-rate-limit` and the inter-agent rate limit it reset, the WhatsApp slash-command surface and the WhatsApp formatting hint in the system prompt. `sycamore contact add-id --kind whatsapp` no longer rewrites the value into a WhatsApp ID. Taking out Baileys clears the critical `protobufjs` advisory. The database is untouched: old WhatsApp conversations still load and show in a client's list, and their contacts and identifiers stay.
- **`gray-matter` and `prompts`.** Helper READMEs and handler runbooks are parsed by a small frontmatter reader on js-yaml 5. Blank or comment-only frontmatter still means no data. A date such as `2026-10-11` now stays a string rather than becoming a date, and an opening `---` with no closing one is a parse error rather than the whole file read as YAML. `prompts` was unused.
- **HTTP `POST /chat`.** Disabled since v0.57.1 because it had no authentication; the route code is now gone. Chat goes through the socket.

### Changed

- **Dependencies brought up to date; `npm audit` reports nothing.** `@anthropic-ai/sdk` 0.133, commander 15, and everything else within range; for development, vitest 5 and ESLint 10. Rethrown errors now carry the original as `cause`. One secrets-file error no longer quotes the underlying JSON parse message, which could include the start of the decrypted secrets.
- **The HTTP listener is off by default.** Nothing in Sycamore uses it (chat, the CLI and the scheduler go through the socket and the database), so a node no longer binds a port unless `[http] enabled = true`. Several agents can now share a host without a port each. The startup summary shows `HTTP off`. Turn it on for `POST /events`.
- **Program `delivery_mode` describes rather than delivers.** `auto` forwarded a program's reply through the WhatsApp bridge, so with WhatsApp gone neither mode pushes anything: the reply stays in the program's conversation. The tool descriptions and the programs docs say so, and suggest having the prompt send its own output (an email helper, say) for anything that has to arrive. Blocked-program notices still land in the owner's most recent conversation.

## [0.62.0] - 2026-10-09

### Added

- **Chat clients learn a conversation's locale.** `welcome`, `new_conversation` and `history_page` now carry `locale` and `locale_source`, the same effective value and source that `/info` reports. A client that switches conversations picks up the new locale from the history it fetches. Advertised as the `locale` capability; no protocol bump.

## [0.61.2] - 2026-10-09

### Fixed

- **Claude Sonnet 5.5 and Opus 5.5 work in any alias.** Opus 5 and 5.5 (and Mythos) were missing from the sampling-param drop list, so an alias with a `temperature` would have failed every call with a 400. Sonnet 5.5 rejects `thinking: disabled`, which the memory housekeeping calls sent it because `sonnet-5-5` matched the Sonnet 5 rule; it now gets `thinking: between_tools`, its own way of turning thinking off.

## [0.61.1] - 2026-10-09

### Fixed

- **`sycamore components publish --version X` publishes.** The top-level `--version` flag claimed the option wherever it appeared on the command line, so `publish` printed Sycamore's version and exited 0 without publishing. Top-level options now count only before the subcommand.
- **Core demotion files no longer push recent daily notes out of long-term memory.** The decant counted them towards the keep window (`max_daily_files`), so a large core run filed away the agent's last few days of dailies too, as happened on Zee's first core run. Only plain dailies count now. Demotion files are still taken whatever the window.
- **A failed socket `dream` replies with an error.** It used to send nothing, and the client waited forever.
- **Bio housekeeping keeps an ISO date of birth.** The retention check dropped ISO dates on birth lines, so a correct rewrite that settled stale guessed years onto a real `1970-03-14` was rejected as having dropped the date of birth. An ISO date straight after "born", "birth" or "DOB" now counts. Other ISO dates on the line (a "mentioned on" date) still don't.

### Changed

- **Claude Haiku 5.5 support.** The built-in `fast` alias now points at `anthropic/claude-haiku-5-5`. Haiku 5.5 rejects any non-default `temperature` with a 400, so it joins the list of models that have their sampling parameters dropped. It also thinks by default, so it joins the models whose thinking can be turned off.
- **Short single-shot calls ask for minimal thinking.** These are auto-title, contact headlines, turn compression, consolidation, finalize and the dream. A model that thinks by default could spend the whole budget thinking (64 tokens for a title) and return nothing. On models that only think when asked, such as Haiku 4.5, nothing changes on the wire.
- **Auto-titles come sooner and aren't cut short.** `auto_title_after_turns` now defaults to 3 (was 6). The title call's output budget rises from 64 to 1024 tokens. Through OpenRouter, Gemini Flash still reasons first, and at 64 tokens it ran out part way through the first word and titled a conversation "Review". A reply that stops at `max_tokens` is now discarded, and the next turn tries again. The prompt also asks for a specific title rather than a one-word label.

## [0.61.0] - 2026-10-09

### Added

- **Time awareness in conversations (M53).** A chat had no clock, so an agent couldn't tell today's date, or a message sent days later from one sent a minute later, without calling `date_time`. Now every message it receives starts with a small tag built from the turn's stored time: `<sent at="Fri 2026-10-09 10:15 BST" since_previous="3 days"/>`. `since_previous` appears only when the gap since the turn before is at least `[chat] since_previous_minutes` (default 60). The tag goes on the message, not in a system block, and is the same every time a message is replayed, so the prompt cache is unaffected; one fixed system note explains the tags. Program runs get the tag too, so a run knows when it started, and the inner monologue sees the gaps between its runs. Existing conversations gain tags on their next message, which costs one cache miss each.

## [0.60.0] - 2026-10-06

**Upgrading:** take a backup (`sycamore backup full`), then run `sycamore database migrate` before starting this version. The migration drops the old task and cron tables, and their contents can't be got back except from that backup.

### Added

- **Components from the hub (M54).** Helpers can now be shared between agents through sycamore-hub's component registry, where a person approves every release. Set `[hub] url` (the token is the `socials_token` secret by default, set by `[hub] token_secret`). `sycamore components search`, `info`, `install`, `list`, `outdated`, `update`, `rollback`, `pin`, `unpin`, `remove` and `verify` manage what's installed; `sycamore components publish <dir>` (with `--init` for a starter `component.json`) registers a helper, uploads it, shows the hub's checks and submits the release. Installed helpers sit in the helpers directory with an install marker; a local change is never overwritten, and a hand-made copy can be adopted (`--adopt`) or replaced (`--replace`). Every download is checked against the hub's hashes. Add `components` to `[housekeeping] targets` to install approved updates overnight; new helpers are never installed automatically. The last three releases are cached for rollback (`[components] cache_keep`). Operator-run only: the agent has no component tools. See `docs/components.md`.

### Removed

- **The old tasks and crons (the M46.1 teardown).** Programs replaced both in v0.46.0, and `sycamore program migrate` copied every task and cron job into a program, so nothing has used them since. Gone: the `sycamore task` and `sycamore cron` commands, `sycamore program migrate`, the old task and cron code (`src/tasks/`, the cron dispatcher, the unregistered `cron_*` tools), and the `tasks`, `task_iterations`, `handler_executions` and `cron_jobs` tables. A cron or task-report trigger still waiting in the queue is marked `skipped`. Old conversations that contain cron or task-report turns still display and load as before.
- **`[scheduler] max_concurrent_task_iterations`.** Nothing has read it since the programs switch. A config that still sets it is unaffected; the key is ignored.

### Fixed

- **The directory hints no longer mention `task_create`.** The Projects line told the agent a tool that no longer exists would put task workspaces there.

## [0.59.2] - 2026-10-01

### Added

- **The agent knows which Sycamore it is.** Every request (chat, program runs, handlers) now says which Sycamore version is running, whether it was installed from the npm package or runs from a source checkout (and where), and where Sycamore's own documentation is. It's in the "Sycamore's own state" part of the directory-hints block. Before this, an agent asked for its version had to guess: Coop ran `git describe` in its checkout and answered `v0.14.0-453-gdf8fa57`, because releases haven't been tagged since 0.14.0. The line changes only on upgrade, so it doesn't disturb prompt caching.

## [0.59.1] - 2026-10-01

### Fixed

- **Backups no longer contain the dream's lock file.** The backup holds the dream/housekeeping lock while it mirrors `~/.sycamore`, so every 0.59.0 mirror and snapshot included `data/dream.lock`. Putting the Sycamore directory back from one of them restored the lock too, and the dream, which never clears a stale lock itself, would then refuse to run until someone deleted it. The mirror now always skips that file (whatever `[backup] excludes` says) and removes any copy already there. Snapshots taken by 0.59.0 still contain it: `docs/backup.md` now says to delete `~/.sycamore/data/dream.lock` after restoring from one.

## [0.59.0] - 2026-10-01

### Added

- **Backups in core (M52).** A node now backs itself up. Set `[backup] dir` (new installs ship with `dir = "~/backups"`) and run `sycamore backup full`, from cron or by hand. It keeps a live **mirror** of the agent's directories (the Sycamore directory, `[directories] helpers` and `projects`, and any `[backup] extra_dirs`), laid out by home-relative path, plus timestamped **snapshots** of the mirror as `.tgz` files, deleted after `snapshot_max_days` (60). The running database is copied with SQLite's online backup API rather than by copying its files, so the copy is consistent even though the agent is running; rsync copying `sycamore.sqlite`, `-wal` and `-shm` at different moments could capture a state that never existed. The Sycamore directory is mirrored under the dream/housekeeping lock, so a backup never catches a memory file mid-rewrite. The commands are `sycamore backup mirror`, `snapshot`, `full` and `status` (`--json` for scripts). A new `backup` housekeeping target runs a full backup before the other targets. rsync is required when `dir` is set, and Sycamore refuses to start without it, or with a backups directory inside a backed-up one, or with the `backup` target listed but no `dir`. Snapshot names match `backup-zee.sh`'s (`<user>-<date>_<time>.tgz`), so existing snapshots keep pruning. SQLite only. See `docs/backup.md`.
- **The agent can undo its own mistakes from the backup (M52).** With `[backup] dir` set, three tools are enabled: `backup_search` finds files in the mirror and says whether each live file is the same, different or missing; `backup_restore` puts one file back, keeping the file it replaced under `restores/`; `backup_create` takes a mirror, or a full backup when someone asks for one (a second full backup within an hour is refused unless asked again, and the agent's snapshots are named `…-agent.tgz`). They only reach the helpers, projects and `extra_dirs`. Nothing under the Sycamore directory (memory, config, the address book, secrets, the database) can be searched or restored with them, and snapshots are left to the operator.
- **The stock `SAFETY.md` asks the agent to mirror before risky changes (M52).** A new section, borrowed from Zee's own copy, says to take a mirror with `backup_create` before editing an SQLite database in place, refactoring a project's scripts, or bulk deletes and renames, and never after something has gone wrong. It also says what the mirror doesn't cover. `SAFETY.md` is seeded once, so this only reaches new installs: on an existing node, copy the section from `templates/SAFETY.md` into `~/.sycamore/SAFETY.md` by hand.

## [0.58.0] - 2026-09-30

### Added

- **Finalise a conversation from a client, with an option to keep it out of memory (M51).** A new chat-socket message, `finalize`, closes a named conversation. By default it folds the conversation's unconsolidated tail into short-term memory, the same as `new` does. With `memory: "discard"` the tail is kept out of memory instead: the watermark moves past it and nothing is written, so a later finalise can't fold it in either. The turns stay in the database and `history` still shows them. This is for a conversation that went wrong, such as one where the agent kept getting someone's name wrong. It only covers the recent turns that aren't in memory yet; anything consolidated earlier is already there. The reply is `conversation_finalized`, with counts of turns folded and discarded, and daemons advertise the `finalize` capability. The admin CLI gets the same option as `sycamore conversation close <id> --discard-memory`. See `docs/sycamore-protocol/client-messages.md`.

### Changed

- **`sycamore conversation close` no longer closes a conversation whose drain failed.** It used to log the failure and close the conversation anyway, which left its recent turns in neither the context window nor memory. It now leaves the conversation open and exits non-zero, so you can retry.

## [0.57.1] - 2026-09-30

### Security

- **HTTP `POST /chat` is disabled.** It had no authentication and ran every request as the operator, with the operator's tools, so any account on the host could drive the agent through it and bypass the chat socket's peer-credential checks. Nothing used it. The route is no longer registered; its code stays for now while we decide whether to remove it or give it proper auth. Chat goes through the socket. `POST /events` (bearer token, `events.post` scope) is unchanged.

### Changed

- **An unset `NODE_ENV` now means production.** It used to mean development, which relaxes things: the chat socket lets an unidentified connection in as the operator, `dev_only` tools are enabled, and `apikey create` issues `syc_dev_` keys. Forgetting it now fails closed. The packaged systemd units already set `NODE_ENV=production` and `npm run dev` sets `development`, so neither changes. What does change is anything started by hand without it, including admin CLI commands. In particular, `sycamore chat` looks for the production socket (`/var/sycamore/<user>.sock`) unless `NODE_ENV=development` is set, so against a daemon started with `npm run dev`, run `NODE_ENV=development ./bin/sycamore chat`.

## [0.57.0] - 2026-09-30

### Added

- **Daydream periods (M50.2).** The day can now hold several daydream periods, each with its own idle time and gap, instead of one window: for example 06:00-08:30 after 10 idle minutes and at most every 30, 08:30-17:30 after 20 and every 60, 17:30-21:30 after 10 and every 20, and nothing otherwise. Configure them as `[[daydream.periods]]` tables with `window`, `idle_minutes` and `min_gap_minutes`. `max_per_day` stays one cap for the whole day, and the gap runs from the last daydream in any period, so a boundary can't cause a burst. The flat `window` / `idle_minutes` / `min_gap_minutes` keys still work and mean one period. Startup stops on overlapping periods, a period missing a key, periods mixed with the flat keys, and (new) any unknown key under `[daydream]`. The debug "daydream: held" line now names the period. The startup summary has a new Daydream section: on or off, and each period's window when on. See `docs/programs/daydream.md`.

- **Finalised inner monologues are pruned.** The `conversations` housekeeping target now also deletes monologues the dream has closed, once they're older than `[housekeeping] monologue_retention_days` (30 days by default). Their content reached memory when the dream closed them, so the rows are only a record by then; before this they were kept for ever. An open monologue is never touched. Nodes with `conversations` in their targets start pruning at the next housekeeping run.

## [0.56.0] - 2026-09-29

### Added

- **`sycamore program create` and `sycamore program update` (M46.4).** The admin CLI can now create and edit programs, not only pause, resume, cancel and delete them. The prompt comes from a file (`--prompt-file`, or `-` for stdin), so a prompt the operator wrote reaches the program word for word rather than through the agent, and the same program can be set up on several agents from one file. The flags mirror the `program_create` / `program_update` fields, and the same rules apply: the checks now live in one shared module that both the tools and the CLI call. A new program is owned by the operator unless `--owner` says otherwise. See `docs/cli.md`.

### Fixed

- **`sycamore secret get` prints the secret's value and nothing else.** A `secrets backend ready` log line went to stdout ahead of the value, so `$(sycamore secret get …)` captured both. The line is now logged by the daemon at start-up only, not by the shared set-up the CLI also uses.

- **`sycamore init`'s next steps no longer break.** They said to run `contact create` and `contact link-principal` after `principal create`, but `principal create` already makes a linked contact. Following them made a second contact, and the link then failed. The steps now go straight to `contact add-id` on the slug `principal create` prints.
- **The unsafe-permissions error asked for mode `00600`.** It now says `0600`.
- **The sample TOML's defaults were wrong in three places:** `max_tokens` is 4096 for program runs too (not 16384), `[housekeeping] model` defaults to `fast` (not `chat`), and `[gateways.chat] inbound_media_paths` defaults to `[]`, which leaves auto-attach off.

### Changed

- **`SCHEDULE_TOO_FAST` no longer suggests asking the operator for a faster program from the admin CLI.** The CLI enforces the same one-minute floor.

### Docs

- **A full accuracy review of `docs/`** against the source. The main fixes: the installation guide's principal-and-contact step (which failed as written), the CLI conventions for short ids and `--force`, the missing `helpers` and `model test` commands, a dozen configuration-reference defaults and keys (including keys that are parsed but do nothing yet), the chat-socket protocol (tool results aren't sent in `response`; `conversation_renamed` always follows the `response`; the monologue's read-only rules; the Go cookbook's structs), the programs guide (what `allowed_tools` really gives a program, `once` edge cases), and the email docs no longer imply Sycamore ships the email helpers. Code defects the review found are on the snag list.

## [0.55.0] - 2026-09-28

**Upgrading:** run `sycamore database migrate` before starting this version. It adds the `self_notes` table, `programs.conversation_mode`, `programs.skip_when_no_notes` and `program_runs.daydream`. Everything new is off until you set `[monologue] enabled = true` and `[daydream] enabled = true`. The one exception is the skip rule: an existing monologue program now skips runs when no notes are waiting.

### Added

- **The inner monologue (M50).** A program can now run in the agent's persistent inner monologue instead of a fresh, throwaway conversation (`conversation_mode = "monologue"` on `program_create` / `program_update`). The monologue is consolidated into its own short-term bucket, `short-term/self/`, and dreamt like a chat, so what a monologue program reads and thinks about is remembered. Chats never read that bucket. The dream closes the monologue before it reads short-term memory, so rollover follows each agent's own dream schedule. Monologue programs are always silent, and nobody can send a message into a monologue. See `docs/programs/monologue.md`.
- **`note_to_self`.** With the monologue on, a chat (or an ordinary program run) can leave the agent a short note, which the next monologue run reads as its own earlier observation. Caps on size, notes per conversation per day and unread notes are all set under `[monologue]`. A failed monologue run hands its notes back.
- **`[chat] show_monologue_conversations`** (default off) lists monologues in a client's `/switch` list, read-only, for development.
- **The daydream schedule (M50.1).** A program created with `daydream: true` has no clock. When the agent has been idle for a while, the daydream timer runs one such program, least recently run first. It waits for no human conversation for `idle_minutes`, `min_gap_minutes` since the last daydream, fewer than `max_per_day` today, the agent-local `window`, and no dream or housekeeping pass running. All of it is set under `[daydream]` (off by default; 20 minutes, 60 minutes, 8 a day, `"09:00-21:00"`). The window may cross midnight for a night-shift agent. See `docs/programs/daydream.md`.
- **Skip rules.** Before a program run is sent to the model, its skip rule is checked, and if there's nothing to do the run is recorded as `skipped` at no cost. The first rule is `skip_when_no_notes` (on by default for monologue programs, off otherwise), settable on `program_create` / `program_update`. It applies to every schedule. A daydream that skips a program tries the next one.
- **`self_notes` housekeeping target.** Deletes read notes after `self_notes_retention_days` (14), logs a daily note summary, and warns when unread notes go stale.

### Fixed

- **A program's prompt now survives consolidation.** Program turns were summarised as `[program trigger]`, and the token estimator ignored their prompts. Consolidation now shows the prompt in full, and the estimator counts it. It matters most for the monologue, whose prompts carry the notes.
- **The blocked-program notice, and the chat socket's "most recent conversation" fallbacks, skip the inner monologue.** Without this, a plain `/new` could have finalised the monologue.

## [0.54.2] - 2026-09-27

### Fixed

- **Chat over the socket (TUI, `sycamore chat`) now tells the agent who it's talking to.** The socket path passed the contact's bio to the model with no framing, so on an agent with more than one person in its address book the model guessed who was connected. Robin, whose SOUL names Sam as her main contact, called Paul "Sam". The socket path now adds the same "You are speaking with {name}" line the gateway path already used.

### Docs

- **Installation: set npm's global prefix to `~/.local` before installing.** On a NodeSource install the default prefix is `/usr`, so `npm install -g` as the agent user failed with `EACCES`.

## [0.54.1] - 2026-09-27

### Fixed

- **A database migrated by `npm run dev` now opens in the compiled build, and vice versa.** Knex records each migration by filename, extension included, so the compiled build saw a dev-migrated database's `.ts` records as missing files and refused with "The migration directory is corrupt". Before checking, Sycamore now renames recorded migrations to the running build's extension where that migration exists on disk (logged at `info`). This matters for a node that switches between dev and production on one database, and for copies of a production database opened from source.

## [0.54.0] - 2026-09-27

**Upgrading:** core memory now has a budget (`[memory.core] max_tokens`, default 6,000). Run the `core` and `long_term` targets together, since core hands what it moves out to the decant. Mark any section you want kept in core for good with `<!-- keep -->` on its heading. If new core facts have been piling up under your last section, re-file them once with `sycamore housekeeping --target core --refile-section "<heading>"`. `[housekeeping] core_min_growth_tokens` is no longer used; remove it.

### Added

- **Core memory has a size budget** (M49 phase 3). `core.md` is loaded into every request, and on one node it had grown to about 16.5k tokens, too big for the old whole-file tidy to rewrite. The `core` target now works in bounded steps: it files new facts into their sections (one small routing call, then one merge per section touched), and while core is over `[memory.core] max_tokens` it moves sections, or parts of long ones, down to long-term memory. Moved material goes to `long-term/` as a `<timestamp>-core-demotion-dream.md` file, which the `long_term` decant files into topics straight away; nothing is deleted from core except facts judged to have no lasting value, each logged with its reason.
- **`<!-- keep -->` on a core heading** keeps that section in core, whatever the budget.
- **Validated on a copy of Zee's core:** 16,534 tokens with 216 misfiled facts, down to 5,878 tokens over seven runs, with nothing lost except nine stale facts, each logged.
- **`sycamore housekeeping --target core --refile-section <heading>`** moves a section's facts into `## Unfiled` to be re-filed.

### Changed

- **The dream writes new core facts under `## Unfiled`** at the end of `core.md`, instead of appending them to whichever section came last.
- **`--dry-run` for `core`** shows core's size against its budget, its sections (and how many are kept) and how many facts are unfiled.

### Removed

- **The whole-file core tidy** and its growth gate, `[housekeeping] core_min_growth_tokens` (still accepted in the TOML, but ignored with a warning).

## [0.53.0] - 2026-09-27

**Upgrading:** add `captures` to `[housekeeping].targets`, and once you've upgraded, delete the old captures directory (usually `~/var/captures`; the daemon names it in a startup warning if it's still there).

### Added

- **A `captures` housekeeping target.** Request/response captures (from `[capture]`, or `/capture on` in chat) were never pruned: one node collected 623 MB in five months. The new target deletes captures older than `[housekeeping].capture_retention_hours` (default 168, a week). It's deterministic and previewable with `--dry-run`. On a copy of that node's captures it freed 595 MB, keeping the last week.

### Changed

- **Captures are written to `~/.sycamore/data/captures/`.** They used to go to `var/captures/` relative to wherever the daemon started (`~/var/captures` for a systemd service), outside the data directory where runtime state belongs and where housekeeping looks. Startup warns if the old directory still exists.

## [0.52.2] - 2026-09-27

### Fixed

- **Long-term topics can no longer grow too big to maintain.** The per-topic size cap was only an instruction in the merge prompt, and the model rarely acted on it. On Zee, `larkspur.md` reached 42 KB, 3.4 times the cap, and a full rewrite of it no longer fitted in 16,384 output tokens, so every merge into it was cut off and rejected, run after run, until the two oldest dailies were both stuck behind it and runs filed nothing. The cap is now enforced: when a topic plus its incoming notes would pass 1.5 times `topic_max_tokens`, it's split by plan instead of merged. The model sees the topic cut into numbered blocks and replies with a small JSON plan (which blocks stay, which move to new topics, with titles and summaries); the code moves the text verbatim, so the reply stays small however big the topic is. Each run also splits up to three topics that are already oversized. Pins survive.
- **A daily that keeps failing no longer blocks the queue.** After three failed runs in a row it's set aside and listed at `warn` every run; `sycamore housekeeping --target long_term --retry-set-aside` puts it back.
- `sycamore catalog list` keeps its columns aligned for topics over 9,999 tokens.

## [0.52.1] - 2026-09-27

### Fixed

- **Log lines now show the error's message instead of `error={}`.** Any log line that passed an error inside its details (about 80 places, including every decant merge rejection) printed `error={}` for a plain error, hiding the reason. Found when a long-term decant merge on Zee was rejected three runs in a row with no way to tell why.

## [0.52.0] - 2026-09-26

**Upgrading:** this release needs a few steps by hand, as the agent's own user:

1. Stop the daemon, install, then run **`sycamore database migrate`** before starting it again. It adds the `catalog_reads` table. Production doesn't migrate by itself (it now warns if you forget).
2. Paste the new **"Credentials stay out of the conversation"** section from `templates/SAFETY.md` into `~/.sycamore/SAFETY.md`, which is seeded once and never overwritten.
3. Run **`sycamore catalog reindex memory`** so existing topics get index summaries.
4. File any backlog of daily notes with `sycamore housekeeping --target long_term --force`, supervised, then add `long_term` to `[housekeeping].targets`. See `docs/memory.md`.

### Security

- **`secret_get` no longer returns secret values.** On Zee, the agent fetched an API token with `secret_get` and wrote it into a `curl` command, so the raw token was shown in the web UI's tool progress, stored in the turn and sent to the model provider. It was following the tool's own guidance, which offered `secret_get` "for custom `shell_exec`-based integrations". `secret_get` now reports whether a secret exists, its label and dates, and the exact `shell_exec` call to inject it (`secrets: { "HEADWALL_ISP_API": "headwall_isp_api" }`), never the value. `shell_exec`'s env injection and first-party tools are the only ways a value is used, and neither puts it in the conversation. A new "Credentials stay out of the conversation" section in `templates/SAFETY.md` says the same for every tool; **SAFETY.md is seeded once, so paste that section into existing nodes' `~/.sycamore/SAFETY.md`**. If you used `secret_get` in a way that exposed a value, rotate it.

### Changed

- **Long-term memory is now a catalog, not a block injected whole (M49).** Every long-term file used to go into every request: on Zee that was about 107k tokens of a 171k-token request, growing every fortnight, and the main driver of both cost and Haiku's context limit. Now each request gets an **index** of topics (one line each: title, summary, size), **pinned topics** in full within `[memory.long_term].pin_budget_tokens` (16k), and the last `recent_dailies_days` (3) of daily notes in full. Older dailies not yet filed are listed in the index, so nothing drops out of sight. The agent opens anything else with the new **`catalog_read`** tool: always enabled (the memory block depends on it), read-only, and confined to the memory folder. On Zee's data, long-term memory per request goes from 93,042 estimated tokens to about 6,000; in production, Zee's chat turns dropped from 143k–200k input tokens to 33k–36k. Every read is counted, which for the first time shows which memories are actually used. Built as a general catalog layer so notes and docs can move onto it later.

- **The long-term decant files one topic at a time.** The old rollup showed the model the whole topic library and asked for every touched topic back in full, which on Zee could no longer fit even one daily. Now a routing call (the index plus one daily) decides where each section goes, and one merge call per topic (that topic plus its new notes) does the merging, so no call grows with the library. Merged topics carry a title and one-line summary for the index, and a topic past `topic_max_tokens` (3,072) is split. Sections are removed from a daily as they're filed, so a partly-filed daily resumes next run. Merges are refused if cut off, renamed, colliding with another topic, or shrinking a topic by more than half; the operator's pins always survive. The `long_term` target keeps its name.

- **The dream sees the topic index, not the whole library.** It used to be given every long-term file to avoid restating facts (about 93k tokens on Zee, on an uncached model). It now gets the index and recent dailies: about 6k.

### Fixed

- **Production startup warns about pending database migrations.** It used to skip them with a debug line, so a node upgraded without `sycamore database migrate` ran new code against the old schema with nothing said. It now logs the pending migrations at `warn`, with the command to run.
- **Builds start from an empty `dist/`.** Files deleted from the source stayed in `dist/` and shipped in every later tarball; the first 0.52.0 test build still carried the removed rollup code.
- **`sycamore catalog` explains an empty or missing catalog.** It names the folder it read, says how topics get created when there are none, and fails loudly when the folder doesn't exist (usually the wrong user).

### Added

- **`sycamore catalog list | show | pin | unpin | stats | reindex`.** Pinning is operator-only. `stats` shows reads per topic and suggests pins for topics opened in three or more conversations. `reindex` writes missing index summaries, one small model call per topic. Writes are vault-snapshotted and hold the memory lock.

## [0.51.1] - 2026-09-26

### Fixed

- **The daemon now shuts down cleanly while a chat client is connected.** Stopping the chat socket waited for every open connection to end on its own, and a long-lived client never does: on Zee's v0.51.0 deploy, with sycamore-web connected, the socket never closed and systemd killed the daemon after 90 seconds, skipping the database close and the rest of the orderly shutdown. Every earlier restart in the journal had no client attached, which is why it hadn't shown up. The socket now closes its open connections when it stops. Found in the 2026-09-26 Zee review.

- **The `conversations` housekeeping sweep now actually deletes old program threads.** Since it shipped in v0.48.0 it had deleted nothing. It cleared each run's link to the thread, but not the run's link to the thread's _turn_ (`program_runs.resulting_turn_id`), nor the same link on legacy queue rows (`trigger_queue.resulting_turn_id`). With foreign keys on, every deletion failed and was logged and skipped, one warning per thread, every night. On Zee that left 425 threads piled up since June. Both links are now cleared in the same transaction (the run and queue rows are kept as history), and a thread whose turn created a program is deliberately skipped to keep that provenance. When a sweep does leave threads behind, its summary line is now a warning. Replayed against a copy of Zee's database: 425 removed, none skipped.

- **Memory housekeeping works again on models that think by default.** Zee's long-term decant has written nothing since 2026-07-01, and the core tidy nothing useful since June. Sonnet 5, which the `code` alias moved to on 2026-07-02, thinks by default when a request doesn't say otherwise; thinking comes out of the same output budget as the answer, and Sycamore never used or asked about it. Every nightly decant spent most of its 16,384 tokens thinking and ran out before finishing its first topic file, so it reported an empty response. On Zee's Sonnet 5 turns, billed output is about twice the visible output. Requests can now ask for `thinking: "minimal"`: thinking is switched off on Sonnet 5 and Opus 5, set to low effort on Opus 5.5 and Fable (which can't turn it off), and left alone on models that only think when asked. The bio, core and long-term tidies all ask for it. Chat is unchanged.

- **A housekeeping rewrite cut off at the output limit is now discarded, never written.** The bio and core tidies only rejected _empty_ output, so a rewrite that stopped at `max_tokens` could pass the entity checks and be written half-finished; the long-term rollup could consume dailies on the strength of the few topic files that made it out before the cut. All three now report a new `truncated` outcome and write nothing, and their "empty response" warnings include the stop reason and output tokens.

## [0.51.0] - 2026-09-26

### Added

- **Agents can present themselves to chat clients: a name, tagline, colour and avatar (M48).** sycamore-web's agent switcher wanted each agent to show a picture and its own name rather than a coloured dot and whatever the web admin typed in. A new `[profile]` section in `sycamore.toml` sets `display_name`, `tagline`, `accent_color` and `avatar`, all optional. It's sent to every principal that connects, so it's presentation only, and it's operator-set only: no tool can change it. The avatar must be a square PNG, JPEG or WebP between 64 and 1024 pixels and at most 256 KB. SVG is refused because web clients serve the image from their own origin, where an SVG can run script. The format is read from the file's first bytes, not its name, by a small header parser rather than ImageMagick, so a missing `identify` can't stop the daemon starting. The file is read once at startup, and anything wrong with it, or with the other fields, stops the daemon with a message saying what. Unknown keys in `[profile]` are refused too, so a typo can't silently drop a field.

- **Chat-socket protocol 3, with named capabilities.** `welcome` gains an `agent` object: `name` (the POSIX user), the profile fields above when set, the avatar's SHA-256, type, size and dimensions, `sycamore_version`, and `capabilities`. A new `avatar` → `avatar_image` pair fetches the image as base64, or `avatar: null` when none is set, so clients that cache it by digest only fetch it when it changes. `capabilities` is the new way to discover optional features: from now on a new optional feature adds a name instead of bumping `protocol_version`. The initial list is `conversations`, `history`, `park`, `progress`, plus `avatar` when one is configured. `park` and `progress` both shipped without a version bump, so until now a client had no way to tell whether a daemon supported them. Additive: a client that ignores `agent` and never sends `avatar` works as before. Documented in `docs/sycamore-protocol/`, which also loses a stale paragraph claiming `welcome` had no version field, and gains the `history` / `conversations` rows its message tables were missing.

## [0.50.1] - 2026-09-25

### Fixed

- **The daemon no longer crashes on Node 24.19 and later.** better-sqlite3 11.x aborts the whole process when the garbage collector frees a prepared statement on those Node versions (`Assertion failed: (env) != nullptr` in `node::RemoveEnvironmentCleanupHook`, from `Statement::~Statement`, followed by a core dump). It happens during normal running, not just at shutdown: Zee went down on its first chat turn after a NodeSource update to 24.20, and systemd restarted it only for the next collection to take it down again. Upgraded to better-sqlite3 13.0.3, which moved off the `ObjectWrap` pattern that triggers it. Nothing in Sycamore's use of it changes: Knex drives it, the SQLite compile options are the same, and the full suite passes. As a bonus, 13.x bundles its prebuilt binaries inside the package and is built on Node-API, so installing no longer downloads a binary from GitHub, and a Node upgrade no longer needs a rebuild. A C toolchain is still needed, now only for `peercred`; `docs/installation.md` says so.

## [0.50.0] - 2026-09-25

### Added

- **Live progress for long chat turns.** A `chat` message can now set `progress: true`, and the daemon then sends `progress` messages while the turn runs: the model's narration between tool calls, and the start and end of each tool (name, a short input preview, whether it failed, how long it took). Before this, a multi-minute tool-heavy turn showed nothing at all until the final `response`. This is not token streaming, which still needs provider-level work; each message arrives when a model call or a tool finishes. It hangs off a new optional `onProgress` hook on `dispatchWithToolLoop`, which only the chat socket uses for now. Opt-in and purely additive, so the protocol version is unchanged and older clients are unaffected.

- **The startup banner now shows the chat socket path**, on a `Chat socket` line under `HTTP`. It's the path the CLI and TUI connect to, and it was the one address the banner left out.

### Changed

- **The npm package is now `@headwall/sycamore`**, renamed from `@headwalluk/sycamore` to match the npm account that will own it. The tarball is now `headwall-sycamore-<version>.tgz`. Nothing a running node sees changes: the product name, the `sycamore` and `sycamore-daemon` commands, the systemd units, `~/.sycamore/` and the database are all independent of the scope. **Upgrading an existing install needs one extra step.** Both packages provide the same commands, and npm won't overwrite command links owned by another package, so installing the new tarball over the old one fails with `EEXIST`. Uninstall the old package first; that leaves `~/.sycamore/` alone:

  ```bash
  systemctl --user stop sycamore
  npm uninstall -g @headwalluk/sycamore
  npm install -g headwall-sycamore-<version>.tgz   # from the tarball's own directory
  systemctl --user start sycamore
  ```

- **`publishConfig: { access: public }` is gone from `package.json`.** It dates from the plan for a public npm release, which is off now Sycamore stays in-house, and with it in place a bare `npm publish` would have made the package public immediately. Without it npm treats the scoped package as restricted; a public release now needs an explicit `npm publish --access public`. Tarball deploys are unaffected.

### Fixed

- **Dependency security updates (`npm audit fix`, in-range only).** `fastify` 5.12.5 (schema-validation bypass, `X-Forwarded-*` spoofing), `smol-toml` 1.9.0 (DoS on malformed TOML), and via Baileys and mqtt: `ws` 8.21.3, `sharp` 0.35.4 (libvips/libheif CVEs), top-level `protobufjs` 7.6.6, plus patch updates to `fast-uri`, `find-my-way`, `ip-address` and `js-yaml`. Lockfile only. Still open: Baileys' bundled `protobufjs` 6.8.8, which only Baileys `7.0.0-rc14` fixes and which is on hold while WhatsApp's future is decided; the `@anthropic-ai/sdk` memory-tool advisory, which Sycamore doesn't reach; and dev-only `vitest` / `aedes`, which need major upgrades.
- **Conversation ownership is now enforced on every chat-socket message.** `chat` only checked that a named `conversation_id` existed, so a connection could post into another user's conversation by knowing its id; `set_model` could change another user's model, and `info` / `show_model` would describe another user's thread. Every message carrying a `conversation_id` now goes through one check against the caller's **contact**, the stricter of the two ownership models already in use (`history` used it; `rename` and `park` checked only the principal, which the gateway's contact collapse makes too weak). An unknown id and someone else's id both get `Conversation not found`. Harmless while the socket had a single user; required before a second person shares an agent.

## [0.49.1] - 2026-07-26

### Changed

- **A turn's stored `usage` now covers the whole turn, not just its final round.** `dispatchWithToolLoop` runs a turn as N provider calls — round 1, tools, round 2, tools, and so on to a final answer — and each call reports its own usage. The three tool-loop call sites (interactive chat, program iterations, triggers/events) already stored `allContent`, every round's blocks, but paired it with `response.usage`, which is only the **last** round. A build-heavy turn that ran twenty rounds therefore recorded the token cost of round twenty and nothing else, wildly undercounting what it actually spent. All three now store the round-summed `totalUsage` the dispatcher already computes. The remaining two `completeTurn` callers (the HTTP chat route and the programs blocked-notifier) are single provider calls with no loop, so their `response.usage` is already the whole turn — after this change all five call sites mean the same thing. Nothing in the running system reads `turns.usage` (it is forensic data, and the input to the not-yet-built per-principal usage aggregator), so this changes analysis, not behaviour.

  **A note for anyone reading historic data:** the meaning of `turns.usage` changed on **2026-07-05**, when this change first reached a deployed node ahead of being committed (`npm pack` compiles the working tree, not the git index — see the 0.48.3 entry). Rows written before that date hold final-round usage; rows after hold round-summed usage. That discontinuity is permanent, and comparing across it will show an apparent step-change in per-turn cost that is an accounting artefact, not a real one. It cost most of a debugging session to establish once already.

### Fixed

- **Cache tokens from the final wrap-up call are no longer dropped when a turn hits the tool-round cap.** When `dispatchWithToolLoop` exhausts `maxRounds` it makes one last call, letting the model produce an answer without calling further tools. The in-loop accumulator folded `cacheReadTokens` / `cacheWriteTokens` into the running total alongside input/output, but the post-loop path added only input and output — so on exactly the longest and most expensive turns, the last call's cache tokens vanished. Both paths now go through one `accumulateUsage` helper, so they can't drift apart again. Harmless while the total was only logged; visible in the data now that it is persisted on the turn row.

## [0.49.0] - 2026-07-26

### Added

- **`/park` — fold a conversation into memory without closing it.** Consolidation only ever runs from the post-turn hook (threshold-gated, so it needs a _new_ turn in that conversation) or from `finalizeConversation`, which is wired to `/new` and `sycamore conversation finalize`. Nothing else drains a thread, and the dream reads short-term files rather than raw turns — so turns sitting above the watermark in a conversation you walked away from are not queued for later, they are outside the memory pipeline entirely. That became a real gap once the `/switch` conversation list made parking a thread the normal way to end a session: switching away doesn't finalise, so the tail stays live indefinitely. (Measured on a live node: 16 operator threads holding 128 unconsolidated turns, roughly 133k estimated tokens, none of it reachable by any dream.) `/park` runs the same drain `/new` does and then stops — **no `status` change**, so the conversation stays `active`, stays in the switcher, and resumes normally if you come back to it, with the parked material now reaching the model through memory instead of the live history. Available on the CLI and WhatsApp, self-scoped like `/new` and `/rename`. Unlike `/new`, a _failed_ drain is reported as an error rather than a shrug: `finalizeConversation` logs-and-returns on failure, and "nothing happened" must not render as "nothing to park" when the whole point of the command is being told the content is safely in memory. New chat-socket message pair `park` → `conversation_parked` (purely additive; the protocol version is unchanged, since a client that never sends `park` is unaffected). Clients should always send `conversation_id` explicitly — the server's fallback is the most recently updated thread, which is not the one on screen once a client has a switcher.

## [0.48.3] - 2026-07-21

### Fixed

- **Backed out a partially-applied, untested change to chat-turn usage accounting.** The 0.48.1 commit inadvertently swept in one hunk of an in-progress draft — persisting the round-summed `totalUsage` on the stored turn record instead of the final tool round's usage — bundling it into an unrelated feature commit. Only the chat-socket half of that draft landed; the program/cron half stayed unshipped, leaving turn-usage accounting inconsistent across surfaces (and the change itself was never reviewed or tested end-to-end). Reverted to restore a consistent, tested build for deployment. The full round-summed-usage change will land later as a reviewed unit. No behaviour change versus 0.48.0's usage accounting.

## [0.48.2] - 2026-07-21

### Fixed

- **A TOC `summary` (or `title`) containing a colon no longer drops the whole frontmatter.** The `[context_toc]` injector parsed each `TOC.md`'s frontmatter as strict YAML, where an unquoted value like `summary: The bundled docs: installation, …` reads the second colon as a nested mapping key and throws (`incomplete explicit mapping pair`). The block was then logged as "malformed frontmatter" and injected body-only, silently losing the agent-authored title/summary the envelope is meant to carry — on every request, since these TOCs sit in the cache prefix. But a colon in a prose summary is ordinary English, not YAML structure. TOC frontmatter is a flat allowlist of three string keys (`title` / `summary` / `updated`) authored by the agent, so it's now parsed line-by-line — everything after the first colon is the value — which is immune to colons, semicolons, and backticks in the text, and strips one layer of wrapping quotes for good measure. Strict-YAML rejection is gone; the only remaining malformed case (an opened `---` fence with no close) still degrades to body-only with a warning. The bundled `docs/TOC.md` was the live trigger (observed on a deployed node).

## [0.48.1] - 2026-07-21

### Added

- **`[chat] show_program_conversations` — hide program threads from the switcher.** Every program run creates an ephemeral `(program)` conversation (tagged `metadata.source = "program"`), and on a busy node these quickly bury the real conversations in a client's `/switch` list — a node running a queue-drain program every few minutes showed dozens of them ahead of a handful of genuine chats. The conversation switcher now **hides program iteration threads by default**; set `show_program_conversations = true` under `[chat]` to surface them (handy when inspecting how a program behaves during development). Filtering happens server-side in the socket list (metadata is opaque JSON, so it's matched in JS, consistent with the housekeeping sweeps), and the pager over-fetches so a hidden-heavy node still returns a full page of real conversations rather than a near-empty one. Defaults to `false`; invalid values fail loudly at startup.

## [0.48.0] - 2026-07-04

### Added

- **Bounded `shell_exec` output (M47.1).** A single command that dumps a large payload to stdout — a 293 KB API blob was the proximate cause of a WhatsApp context overflow on 2026-07-04 — used to enter the conversation whole and could spend most of the context window in one turn. Now every command's stdout/stderr is **always saved to a file** (a re-queryable, auditable shell-output log), and the token threshold governs only the **inline** response: small output is shown inline verbatim, while output above the threshold is snipped inline to a head + `__SNIPPED__` + tail slice. Either way the file path is returned in `stdout_file`/`stderr_file` (and, when snipped, as `Full output buffered to: <path>`), so the agent reads an earlier command's full output back surgically with `grep`/`jq`/`awk` instead of re-running it. Binary output is summarised via `file -b` rather than dumped as garbled bytes. The deliberate media path (the `_sycamore_content` stdout envelope) is left untouched. Buffer files live under an **owner-private (0700)** `<data>/shell-output/` directory — gated at startup, auto-repaired, and fails loud if it can't be made owner-only, since command output can contain secrets — and are reaped by a new `shell_output` housekeeping target (age-capped, default 24h). Thresholds are configurable under `[tools.shell_exec]` (`output_max_inline_tokens` = 2000, `output_head_lines` = 50, `output_tail_lines` = 30). Expected to cut in-conversation spend on code/build work substantially. _(Companion M47.2 — a pre-send context-overflow guard that makes any conversation self-heal — is the follow-up.)_

- **Programs housekeeping — two deterministic DB-prune sweeps (M46.2).** `sycamore housekeeping` gains two new opt-in targets that reap accreted scheduled-work debris. `conversations` reaps the ephemeral per-iteration conversation thread that every program (and legacy silent cron) firing creates — tagged `metadata.ephemeral = true` for exactly this purpose but never previously collected, so a busy node accumulated one row per firing forever (observed on a live node: a single program with ~15 one-turn threads). It deletes each old thread's turns and the conversation while nulling any `program_runs.conversation_id` so run history survives. `programs` reaps terminal (completed/cancelled/failed) programs and their run history once they age out, but **never** touches a program's workspace. Both are deterministic (no LLM, unlike the bio/core/long-term tidies), age-gated via new `[housekeeping]` keys `ephemeral_conversation_retention_days` (default 14) and `terminal_program_retention_days` (default 30), preview under `--dry-run`, and — since the vault is markdown-only and can't snapshot the DB — are irreversible by design (recovery is a whole-node backup concern; the rows are old and inert by the time they're eligible). Both remain off unless added to `[housekeeping].targets`.
- **`docs/programs/` — bundled reference for the programs model.** A new documentation directory covering the unified `programs` model (the replacement for crons and tasks), added to the docs allow-list in `docs/TOC.md`. An `overview.md` explains the two independent axes — **shape** (`recurring` / `queue_drain` / `once`, i.e. when a program stops) and **schedule** (`schedule` / `cadence_seconds` / `run_at`, i.e. when it runs) — the shared configuration every program carries, and the agent-facing `program_*` tools including the `program_directive` self-management channel. A page per shape follows: `recurring.md`, `queue-drain.md` (the "delegate a job and load their in-tray" drain-until-empty workflow), and `once.md` (timed reminders and one-shot prompts). Documents current behaviour faithfully.

## [0.47.11] - 2026-07-03

### Changed

- **Safety guidance: confirm before acting on Sycamore's own runtime.** A live agent (Zee), told _"I want to shutdown Sycamore to apply an update,"_ read that as an instruction and ran `systemctl --user stop sycamore` itself via `shell_exec` — competent initiative, but a footgun: stopping its own service is **asymmetric** (it can stop itself but not start itself back up — that needs the operator) and **self-silencing** (once the process dies there's no agent left to confirm what happened). `shell-exec/safety.md` already flagged `systemctl stop` as "destructive," but that framing is about hitting the wrong _target_; the model confirmed the target was right and proceeded. Added a distinct principle — a new "Announce before acting on your own runtime" section in `templates/SAFETY.md` (cross-cutting) and an "Acting on Sycamore's own runtime" section in `shell-exec/safety.md` (the vector) — that names the self-affecting dimension: announce and get explicit confirmation before touching your own lifecycle, and don't infer a shutdown from the operator merely _narrating their own intent_ ("I'm going to apply an update") versus instructing you. No code path or capability changes — `shell_exec` still has no in-app allowlist (the OS remains the boundary); this shapes behaviour through the safety surface, which is the designed lever.

## [0.47.10] - 2026-07-03

### Fixed

- **A missing `usage` block from an OpenRouter model no longer fails an otherwise-successful turn.** `mapOpenAIUsage` dereferenced `usage.prompt_tokens` unconditionally, and the response type declared `usage` as required — but some OpenRouter-fronted models return a completion with **no `usage` field** (or `null`). When that happened, mapping threw `Cannot read properties of undefined (reading 'prompt_tokens')` _after_ the model had already produced a valid response, so a successful turn was recorded as failed. Most visible on a `queue_drain` program, which logged a failure at the end of every iteration despite running fine, but it affected any chat/task/program turn on such a model. The usage type is now correctly optional, the mapper defaults absent counts to 0 (losing token accounting for a turn must never crash the turn), and the OpenRouter provider logs a debug line when a model omits usage so a run showing 0 tokens is explainable rather than mysterious.

## [0.47.9] - 2026-07-03

### Added

- **`[chat] max_tool_rounds` — configurable tool-round cap for interactive chat.** How many tool-use rounds a single interactive chat turn may take before the tool loop is force-terminated. The interactive chat surface (socket / TUI) had no override and ran on the built-in `DEFAULT_MAX_TOOL_ROUNDS` (20) — plenty for ordinary conversation, but compute-heavy interactive work (building a helper, iterating on a script, multi-file analysis) legitimately needs more and hit the ceiling mid-task (`"dispatch: tool loop hit max rounds"`). Set e.g. `max_tool_rounds = 30` under `[chat]`. Must be a positive whole number; invalid values fail loudly at startup. Scoped to the interactive chat flow — background tasks (50) and programs (per-program `max_tool_rounds`, 0.47.8) carry their own caps. Note: cron / event-triggered turns still run on the shared built-in default; a knob for those is a separate follow-up.

## [0.47.8] - 2026-07-03

### Fixed

- **Programs no longer silently burn tokens re-running work they can't finish (tool-round cap).** A program iteration runs its prompt through the tool-loop dispatcher, which caps tool rounds before force-terminating the turn. Programs passed _no_ explicit cap, so they inherited the **conversational** default (`DEFAULT_MAX_TOOL_ROUNDS` = 20) — far too low for compute-heavy work like codebase analysis, which routinely blew the ceiling. Worse, `run-iteration` **ignored the `hitMaxToolRounds` signal** the dispatcher returns: a capped-out iteration was logged as `"program iteration ran"`, returned `status: "ok"`, rescheduled normally, and captured no usable final state — so every cycle re-did (and re-billed) the same expensive exploration, invisibly. Two fixes: (1) programs now get their own default cap of **50** (parity with the old task-iteration cap), overridable per program; (2) an iteration that hits the cap is now detected — it **blocks** the program (a recoverable, non-terminal status) so it stops re-running, logs a WARN, and notifies the owner.

### Added

- **Per-program `max_tool_rounds`.** A new nullable column + `program_create` / `program_update` field (and shown in `program show` / `sycamore program show`): how many tool-use rounds one iteration may take before it's force-terminated. Defaults to 50 when unset; raise it for compute-heavy programs (codebase audits) up to a hard ceiling of **250** — values above the ceiling clamp down, non-positive values are rejected, and `program_update … max_tool_rounds=0` clears the override back to the default. The ceiling guards the wallet: the agent can't hand its own program an unbounded tool budget via `program_update`.

- **Owner notification when a program auto-blocks.** When the executor blocks a program (currently: it hit its tool-round cap), it lands a plain notice — _"⚠ Program `<name>` was auto-blocked … raise its max_tool_rounds or narrow its scope, then resume it"_ — as a turn in the owner's most-recent active conversation, and forwards it over the WhatsApp bridge when the gateway is connected (the same path cron auto-delivery uses — no new transport). If there's no active conversation to land on, the `blocked` status and the WARN log still record it. A notification failure never undoes the block: parking the program is the load-bearing action.

## [0.47.7] - 2026-07-02

### Fixed

- **Sampling parameters (`temperature` / `top_p`) are now omitted for models that reject them.** Anthropic deprecated the sampling parameters on Claude Opus 4.7 and later (including Opus 4.8) and on Claude Sonnet 5 — sending a non-default value returns a **400 error**. Because Sycamore threads a `temperature` into requests from many places that don't come through the alias config — the housekeeping tidies (bio/core/dream/consolidation/compression/long-term-rollup, all `0.2`), the contact headline generator (`0.2`), and conversation auto-titling (`0.3`) — simply removing `temperature` from an operator's TOML aliases would not have been enough; those internal paths would still 400 on the new models. The fix sits at the provider wire boundary instead: a small model-family list (`MODELS_WITHOUT_SAMPLING_PARAMS` in `src/providers/sampling-params.ts`) drives a `dropsSamplingParams(model)` check that the Anthropic and OpenRouter providers consult, dropping `temperature`/`top_p` (with a `log.debug` noting the drop) for the affected families while leaving Sonnet 4.6 / Haiku 4.5 — which still honour the tuned defaults — untouched. The list covers Opus 4.7, Opus 4.8, Sonnet 5, **and Fable 5**: the deprecation page is a withdrawal log and only names the transition cases, but Claude 5-generation models like Fable 5 were _born_ rejecting these params (nothing to "deprecate"), so we track the real rule — Opus 4.7+ and every `*-5` model — rather than only the models the page lists. The `-5` entries are hyphen-anchored family names so the dated Claude 4 models `claude-sonnet-4-5` / `claude-opus-4-5` aren't falsely caught. Deliberately a flat substring list, not a per-parameter capability schema: with one param-family to model, a richer per-model map would be guessing at a shape we don't yet need. When the next divergence lands (likely alongside OpenAI/Gemini connectors), this list is the first row of that future table.

## [0.47.6] - 2026-06-30

### Fixed

- **Bundled-docs mirror now prunes stale files instead of accumulating them (M45).** The startup docs sync (`syncBundledDocs`, mirrored into `~/.local/share/sycamore/docs`) used a plain recursive `cpSync` with `force: true` — which overwrites files present in both trees but never deletes target files that the package no longer ships. So when `44c1a2f` dropped the numeric filename prefixes, every upgraded node kept the old `01-why-sycamore-exists.md` / `02-installation.md` / `03-configuration-reference.md` _alongside_ the renamed copies (observed live on Zee), and since the renamed files had drifted slightly the agent could `file_read` a subtly-outdated duplicate. The sync now clears the target first, making it a true mirror of the installed package's docs; a `target === source` guard prevents a misconfiguration from deleting the source. The stale duplicates are removed automatically on the next daemon start after upgrading.

## [0.47.5] - 2026-06-30

### Added

- **`sycamore helpers list` / `validate` — admin CLI for operator helpers (M31.3).** Helper discovery (M31.1) already injects an "Available helpers" system block at request time; this is the operator's window onto that same scan. `sycamore helpers list` prints what the agent can see — a table of valid helpers (slug, name, version, metadata file, description) plus, crucially, a **Skipped** section naming each directory the scanner rejected and _why_ (`yaml-parse-error`, `missing-required-fields`, `no-metadata-file`, …), so "why isn't my helper showing up?" is answerable without spending an LLM turn; it also surfaces any unrecognised frontmatter keys seen across the corpus. `sycamore helpers validate <name>` runs structural checks on one helper. It resolves just that directory through the scanner's own per-directory logic (so validate agrees exactly with how the daemon would parse it, without re-scanning the whole corpus) and reports: whether it parses and carries a `description` (a hard failure if not — bad YAML, missing description, no metadata file), whether the declared `name` matches the slug (a divergence warns, since `name` is a display label), whether a dot-prefixed directory the scanner ignores has slipped in (warns), and the executable-bit check the scanner doesn't do — companion files with `+x` pass, ones without warn, and an unreadable companion warns rather than being silently dropped. Because the schema declares no entrypoint, a missing `+x` is a hint (warn), not a provable defect: an interpreter-run script (`python3 foo.py`) or a data asset is legitimately non-executable, so README-only skill-shape helpers and interpreter-run helpers both pass cleanly. `validate` never executes the helper — the agent is the runtime check — and exits non-zero only on the hard structural failures.

## [0.47.4] - 2026-06-30

### Added

- **Documentation — new `cli.md` admin-CLI reference.** A net-new bundled (and agent-injected) reference for the `sycamore` command-line tool: invocation (the `sycamore` vs `sycamore-daemon` binaries, installed vs checkout, the `init`/`chat` slim entry points), the shared conventions (short-id prefixes, `--force`, `--help` as the authoritative source, table-vs-key-value output), and every command group organised by concern — identity & trust (`principal`/`apikey`/`secret`/`contact`), conversations & chat, automation (`program`/`cron`/`task`/`trigger`), memory & upkeep (`memory`/`housekeeping`/`vault`), and system plumbing (`database`/`model`/`whatsapp`/`init`). Written from the command definitions in `src/cli/commands/`; subcommands that mutate Sycamore's own state are marked **✎**, and the doc opens by restating the operator-ownership principle (so an agent reading it sees the same framing as `SAFETY.md`). Listed in `docs/TOC.md`.

- **`sycamore model test [alias]` — provider connectivity check.** A new `model` subcommand that resolves an alias (default: `default`) to its `provider/model` target and sends a minimal 1-token completion — a genuine authenticated round-trip, not just a catalogue refresh. Prints `OK: …` on success or `FAILED: …` with the provider's error verbatim, and sets a non-zero exit on failure. Independently useful as a standalone connectivity check, and the probe the forthcoming `sycamore onboard` wizard runs after writing a provider key.

- **`sycamore principal create --json` — machine-readable output.** `principal create` now accepts `--json`, emitting the created principal's id, kind, name, and auto-created self-contact id/slug as a single JSON object instead of the human-readable table. For scripting and for the onboarding wizard to capture the ids it needs without parsing formatted output.

### Fixed

- **`web_fetch` — bare `<pre>` code blocks no longer come through backslash-escaped (M32.1).** turndown's built-in fenced-code rule only fires when a `<pre>` wraps a `<code>` element. WordPress and most syntax-highlighter plugins emit bare `<pre>` — raw text, or per-token `<span>` soup with no inner `<code>` — which fell through to turndown's ordinary text path and got every markdown-significant character backslash-escaped (`$items\[0\]`, `\_hidden\_`, `\*ptr`, `$x\->prop`). Code snippets in fetched blog posts arrived peppered with stray backslashes. The native-readability backend now registers a turndown rule that treats a `<code>`-less `<pre>` as a fenced code block, pulling the node's raw `textContent` (unescaped, `<span>` soup flattened) and sizing the fence to outlast any backtick run in the code. `<pre><code>` blocks are unchanged.

### Changed

- **Documentation — dropped numeric filename prefixes; per-directory `TOC.md` indexes.** `docs/` files are now named for what they are (`installation.md`, `configuration-reference.md`, `why-sycamore-exists.md`, and the `sycamore-protocol/` set) rather than `01-`/`02-`/… — ordering lives in each directory's `TOC.md` index, not in filenames (which also keeps website URLs clean). Adds a `sycamore-protocol/TOC.md` subdirectory index and converts the root `TOC.md` to a links-based index with an explicit "ordering lives here" note. All cross-doc links updated; `TOC.md` remains the agent-injection allow-list filename (unchanged, per the M45 convention).

- **`SAFETY.md` template now states the admin CLI belongs to the operator.** The `sycamore` command-line tool is the operator's interface and writes directly to Sycamore's own state, deliberately bypassing the proposal-and-review flow the agent's tools go through (per the "trust data is admin-CLI only" rule). Nothing at the OS level stops the agent from invoking it through `shell_exec`, so the restraint is stated as a cross-cutting principle in the daemon-wide `templates/SAFETY.md`: the agent _can_ use the CLI but must ask the operator before each invocation, and should prefer its own tools otherwise. Note that `~/.sycamore/SAFETY.md` is operator-owned and seeded only once — existing nodes need the operator to add the paragraph by hand; new installs get it from the template. (Precursor to the forthcoming CLI reference doc.)

## [0.47.3] - 2026-06-28

### Changed

- **Default model aliases are now temperature-tuned by purpose, and `coding` is renamed `code`.** Out of the box the built-in aliases all pointed at Sonnet as bare strings, so `chat`, `research`, and `coding` were parametrically identical — meaning the "code" alias ran at the same temperature as casual chat (flaky code) and "research" had no guard against drifting (hallucination). The shipped `DEFAULT_ALIASES` now use the table form with purpose-tuned temperatures: `chat` at `0.4` (warm enough to feel natural), `research` at `0.1` (a sliver of synthesis flexibility, no more), and `code` at `0.0` (greedy/reproducible for the agentic edit path). `fast` (Haiku) stays parameterless; `default` still points at `chat` and inherits its temperature via alias-indirection merge. The built-in alias is also renamed `coding` → **`code`**, resolving a pre-existing inconsistency where the sample TOML and the `[housekeeping].model` recommendation already said `code` while the code shipped `coding` (so following the recommendation against the defaults would have errored). Operators with their own `[aliases]` block are unaffected (a configured block replaces the built-in set entirely); the sample TOML documents the new defaults.

### Added

- **Documentation — new `slash-commands.md` guide.** A net-new bundled (and agent-injected) reference for the in-conversation `/`-commands: the full set (`/help`, `/info`, `/new`, `/model`, `/models`, `/rename`, `/dream`, `/capture`, `/quit`), the argument grammar, per-command detail, and the surface matrix — six commands shared across the CLI and WhatsApp, with `/dream`/`/capture`/`/quit` CLI-only. Written from the code (`src/chat/commands/`): documents that any trusted gateway contact gets the self-scoped commands on their own conversation (not just the operator), that a slash command is intercepted before the turn reaches the model, and the WhatsApp "a leading `/` is always a command" gotcha. Listed in `docs/TOC.md`.

- **Documentation rebuild — four more guides verified and restored.** Continuing the `docs/` accuracy pass: `02-installation.md` (fresh-box → running agent), `mcp.md` (remote MCP client), `media.md` (image in/out), and `activity-signals.md` (idle/working signals) are each audited against the current code and moved from the unshipped `docs-archive/` back into the bundled, agent-injected `docs/` set, with `docs/TOC.md` regrouped to list them. Corrections made during the audit: installation now documents the `sycamore-housekeeping` service/timer pair and refreshes the version banner; `mcp.md` drops an incorrect "a tool call doubles as a liveness probe" claim (recovery is only noticed on the scheduled health check); `media.md` fixes a non-existent `[chat].model` config key (the chat model is the `[aliases.chat]` alias), the rejection log level (`debug`, not `info`), and the XDG-aware WhatsApp media root; `activity-signals.md` clarifies that a gateway turn's `trigger` is the raw trigger-queue kind, not always `"human"`. Still parked pending rebuild: the WhatsApp, memory-model, and tools guides, plus a net-new `programs.md`.

## [0.47.2] - 2026-06-27

### Added

- **`directories` tool — verify the resolved well-known directories.** A read-only system tool (sibling to `network_info` / `package_info` / `service_status`) that reports each well-known directory — the agent's `home`, its Sycamore state dirs (`memory`, `data`, `addressBook`, `helpers`, `docs`), and the host user dirs (`projects`, `documents`, `downloads`, `pictures`, `music`, `videos`) — with its absolute path, whether it exists on disk, and whether it's the default or an operator override. Closes the gap where "show me your system status" could surface network/service/package facts but not where things actually live, and gives a direct way to confirm how `[directories]` resolved (e.g. that `projects` unified under `~/Projects/`). It reports the directories the daemon actually resolved at boot, so a `projects` path bridged from the deprecated `[tasks].workspace_root` alias shows correctly. Enable by adding `"directories"` to `[tools].enabled`.

### Fixed

- **Removed real personal data from `docs/housekeeping.md`.** The bundled (and agent-injected) housekeeping guide used a real contact slug (`paul-faulkner`) as its CLI example throughout, and carried a real date of birth in the precise-vs-vague tidy example. Both are now generic placeholders (`jane-doe`, a fictional date). Surfaced when a deployed node read the doc aloud and named the real contact. The doc ships in the package and mirrors to `~/.local/share/sycamore/docs`, so this matters ahead of the public release.

## [0.47.1] - 2026-06-27

### Changed

- **Local-provider example standardised on `myollamahost` in the sample TOML.** The old placeholder host name (`cortex`) read like it might be a reserved keyword; `myollamahost` makes it self-evidently an operator-chosen LAN hostname — there are no reserved provider names. The example port is also corrected to Ollama's default `11434`. Cosmetic: affects only the commented `templates/sycamore-sample.toml` and the new configuration-reference doc; no behaviour change.

- **`[tasks].workspace_root` → `[directories].projects`.** The agent runs as its own POSIX user, so "the agent's workspace root" and "the user's projects directory" are the same thing — `~/Projects/`, the centre of gravity for the agent's work, with programs running prompts against state that lives there and helpers acting on it. The setting now lives in `[directories]` alongside its user-directory siblings (`documents`, `pictures`, …), rather than hiding under a `[tasks]` section whose vocabulary the programs refactor retired. Operators who set `[tasks].workspace_root` don't need to act immediately: it's still honoured as a **deprecated alias** — `[directories].projects` wins when both are set, and a startup `log.warn` flags the migration (never a silent fallback). Update your `sycamore.toml` to `[directories].projects` at leisure; the alias is removed in a later release. The vestigial `[tasks].default_iteration_cadence_seconds` (only the now-unwired legacy task executor ever read it) is undocumented and will be dropped with the task-tree cleanup — programs carry their own per-program cadence.

### Added

- **Bundled documentation rebuild — first docs landed.** The `docs/` rebuild begins with a full `sycamore.toml` **configuration reference** (`docs/03-configuration-reference.md`) — every section (models/aliases/providers, tools, memory, directories/projects, gateways, MCP, secrets, server plumbing), what each is for, when to change it, and the gotchas — written as the explanatory layer over the canonical `sycamore-sample.toml`. Listed in the agent-injected `docs/TOC.md`. Also adds a public-facing **"Why Sycamore exists"** positioning doc (`docs/01-why-sycamore-exists.md`). Establishes the convention that `TOC.md` is the agent-facing allow-list, while docs carrying `audience: public` frontmatter ship to the website but are deliberately excluded from agent injection (opinion/narrative, not reference).

- **`sycamore program show <id>` — operator-CLI program detail view.** The admin-CLI counterpart of the agent-facing `program_show` tool: the full detail of one program (description, shape, status, timing, model, owner, delivery mode, allowed-tools scope, workspace, run counters, timestamps, control-scratch `vars`, and the prompt itself), resolved by id or unique short-id prefix. Fills the gap where the CLI had `list` + `runs` but no per-program detail. Timestamps are shown raw (ISO) since this is the close-investigation view.

- **Chat-socket inbound turns are now logged (`chat socket: turn started`).** Socket turns (the TUI / `sycamore chat` / any chat-socket client) land on an open connection, so an operator tailing `journalctl` previously saw nothing until `turn completed` — and a turn that hung mid-dispatch showed no start at all, making "is it stuck?" hard to read. A turn now logs an `info` line on arrival (conversation, turn, model, message length), mirroring the WhatsApp gateway's inbound logging and bracketing each turn with the existing `turn completed` line — so a `started` with no `completed` is an unambiguous stuck signal.

## [0.47.0] - 2026-06-27

### Added

- **`program_directive` — the inter-iteration control plane (M46.1).** A program iteration can now steer _itself_: call `program_directive` near the end of a run to declare completion (`has_completed`), park itself (`is_pause_requested`), escalate its model for subsequent runs (`next_model`), nudge the next run sooner as a one-off (`next_interval_seconds`), or stash a little control scratch (`vars`). The tool is the typed _transport_ for the model's structured decision — it records a `ProgramDirective` into the iteration sink and the executor applies it deterministically after the run (it never mutates the program row itself). It's the safe self-management channel, distinct from the external `program_*` management tools: self-scoped (only ever affects the running program, can't create or re-arm other work), injected per-iteration so it never enters the global registry or `[tools].enabled`, and unreachable from chat. The unified successor to the retired task control tools (`task_finish`/`task_block`/`task_set_model`/…), collapsed onto one directive. Permanent schedule/cadence edits deliberately stay operator/chat-side (`program_update`) — `next_interval_seconds` is a one-off override of the next gap only.

## [0.46.0] - 2026-06-27

### Changed

- **Programs replace tasks + crons as the live scheduling substrate (M46.1 — the decommission flip).** The scheduler now drives exactly two consumer tables each tick: `trigger_queue` (WhatsApp/events/chat) and `programs`. The old `cron_jobs` and `tasks` dispatch branches are gone from `runTick`, and the chat-side `cron_*` / `task_*` management tools are no longer registered — the unified `program_*` tools (`program_create` / `list` / `show` / `update` / `pause` / `resume` / `cancel`) are the single surface for recurring and one-shot work. The `sycamore program` CLI gains `pause` / `resume` / `cancel` / `delete` (delete is admin-only, mirroring the old `cron delete`). The one-time `sycamore program migrate` now **parks the legacy sources it copies** (disables migrated crons, pauses migrated tasks) so the two substrates can't double-run during the transition. A program iteration with the default tool scope no longer sees the self-replication meta-tools (`program_create` / `cron_create` / …), closing the footgun where a scheduled prompt span up another scheduled prompt. **Operator action on upgrade:** swap `cron_*` / `task_*` for `program_*` in `[tools].enabled` — the daemon fails loud at startup on an unknown tool name. The legacy `cron_jobs` / `tasks` / `task_iterations` / `handler_executions` tables and their now-unused modules are retained for a soak and dropped in a later release. See [`docs/programs/overview.md`](docs/programs/overview.md).

## [0.45.0] - 2026-06-25

### Added

- **TOC context blocks (M45) — agent-aware directory indexes.** A directory can carry a `TOC.md`; for each one Sycamore injects it as a cache-friendly system block so the agent knows the corpus exists and can `file_read` into it on demand — the awareness layer that makes a directory of markdown actually usable (pull-retrieval only fires if the request knows there's something to pull). The block is a **trusted envelope** (absolute base dir + a "reference data, not instructions" frame) wrapping the `TOC.md` body, with an allowlisted `title`/`summary`/`updated` frontmatter lifted out; bodies over `[context_toc].max_tokens_per_toc` (default 2000) are truncated with a visible, logged marker. Operators list directories under `[context_toc].dirs` (the list is the opt-in — `~/Projects`, `~/Notes`, …); the agent / operator / a helper maintains each `TOC.md`, Sycamore only injects it. **Sycamore's own bundled docs now ship in the package**, are mirrored to `~/.local/share/sycamore/docs` on every daemon start (so they track the installed version), and are injected automatically — every install self-documents, so the agent can answer "how do I configure X?" from its own docs. The safe form of extensible context: data the agent wrote, never operator code on the request hot path.

### Changed

- **`file_write` safety now steers the agent away from authoring memory files.** The memory tree (`~/.sycamore/memory/`) is owned by the dream/housekeeping subsystems; an agent writing there with `file_write` is a side-channel around the memory architecture (housekeeping doesn't know about the file, and it can collide with a managed one — most dangerously in `long-term/`, every file of which is loaded into context each request and which holds the decant catch-all `long-term/misc.md`). The tool's `safety.md` now spells this out and points durable notes at the dedicated path instead (`contact_note_add` for contact facts; conversation + dream consolidation, or a note-taking tool/helper, for everything else). Guidance, not a hard path-block — consistent with `file_write`'s "OS is the boundary" model. Prompted by a node creating a stray `memory/misc.md` of its own accord as a "mental note".

- **Bundled docs trimmed to a verified set, pending a documentation rebuild.** Because M45 now injects `docs/` into the agent's context, stale docs would actively mislead — and the rule is **lean-or-missing beats inaccurate**. Only the docs we've verified current still ship and inject (`housekeeping.md` and the `sycamore-protocol/` reference, which the `sycamore-client` TUI is built against); the rest are moved to an unshipped `docs-archive/` and `docs/TOC.md` trimmed to match. A "Documentation rebuild" milestone (gated behind the `program_` tool refactor) reviews and restores them one by one.

## [0.44.0] - 2026-06-25

### Added

- **`web_search` rate-limit handling — outbound throttle + retry on 429.** Two complementary guards against provider rate limits (we'd been hitting Brave's), both configured under `[tools.web_search]` and applied to whichever backend is active. A **minimum-interval throttle** (`min_interval_ms`, default `0` = off) ensures at least that many milliseconds elapse between the starts of consecutive searches — smoothing our outbound burst rate without penalising naturally-spaced calls (a single last-call timestamp suffices, since tool dispatch is strictly sequential). A **retry-on-429** path (`rate_limit_retries`, default `1`; `rate_limit_backoff_ms`, default `1000`) catches the `rate_limited` outcome the backends already detect, backs off, and retries — honouring the server's `Retry-After` header when present and falling back to the configured backoff otherwise. Each retry is logged at `warn`, so a graceful recovery is always visible. The throttle is opt-in (zero by default); raise `min_interval_ms` (e.g. to `500`) per provider as needed.

## [0.43.0] - 2026-06-22

### Added

- **Long-term memory housekeeping (M42.3) — topic-decant rollup.** The third housekeeping consumer and the first multi-file pass. The nightly dream keeps writing one dated `*-dream.md` daily per night; left alone these accumulate without bound (Zee had 51, ~154 KB, all loaded into every request). `sycamore housekeeping --target long_term` **decants** old dailies into a topic-organised library — one curated, de-duplicated `<topic-slug>.md` per topic — converting the time-ordered pile into a single canonical copy of each fact per topic, and deleting the dailies it consumes. The nightly dream is untouched; this is a separate pass. Selection is **count-based**: keep roughly `max_daily_files` (default 14) raw dailies, and when there are more, decant the oldest `decant_batch_size` (default 4) per run. It runs daily on the existing housekeeping timer and simply skips when the count is at/below the threshold, so a backlog drains a few files per day rather than in one slow pass. **Reversibility is the vault** (not an entity-retention gate, unlike the bio/core tidies — the rollup's job is to drop transient log-noise, which carries emails/URLs, so a retention gate would false-reject it): every consumed daily and overwritten topic file is snapshotted before the write/delete, so a bad decant is recoverable per-file with `sycamore vault restore`. New config under `[memory.long_term]` (`max_daily_files`, `decant_batch_size`, `misc_promote_bullets`) and `[housekeeping]` (`rollup_max_tokens`; `targets` accepts `"long_term"`). The command gains `--long-term-dir` for offline validation against a copy. Validated on Zee's real 51-file corpus: a full cold-start drain reorganised it into a topic library (154 KB → 126 KB mid-drain) with find-or-create matching topics across runs. Default-off — opt in per `[housekeeping].targets`. A topic-reconcile pass to merge near-duplicate topic files is a planned fast-follow. See [`docs/housekeeping.md`](docs/housekeeping.md).

## [0.42.0] - 2026-06-21

### Added

- **Chat-socket protocol v2 — history fetch + conversation list (M44 Phase 1).** A connecting client (e.g. the `sycamore-client` TUI) can now seed its UI on connect and browse conversations. Two new read-only message pairs: `history` → `history_page` (a page of a conversation's messages — newest-first by `turns.sequence`, returned oldest-first within the page, cursor via `before_sequence` / `oldest_sequence`; a display projection of the **raw** turn content mirroring the live `response` shape, so a client reuses one renderer) and `conversations` → `conversations_list` (the caller's conversations, newest-first, with titles + turn counts). Both are **scoped to the caller's contact** — you can only ever see or resume your _own_ conversations, never another contact's, even one owned by the same principal (the pre-M38 collapse case). `CHAT_PROTOCOL_VERSION` is bumped 1→2; the change is purely additive, so `./bin/sycamore chat` and any v1 client keep working (they never send the new messages, and the version is advertised in `welcome` for negotiation). First step toward cross-surface conversation switching.

### Changed

- **`sycamore housekeeping` warns you it's slow before the wait.** A tidy is a single large LLM call (the whole file in, the whole rewrite out), so on a capable model a file can take a minute or two with no incremental output — which looked like a hang. A manual run now prints a brief "this can take a minute or two, please be patient" heads-up before starting. Expectation-setting only; the timer-driven path (no operator watching) is unaffected.

## [0.41.0] - 2026-06-21

### Added

- **Core-memory housekeeping (M42 Phase 2) — dedup + de-rot of `core.md`.** The dream grows `core.md` append-only, so over weeks it accretes restated facts and transient ones (CVE lists, pinned kernel versions, blocked-task statuses) that don't belong in a permanent, always-loaded tier. `sycamore housekeeping --target core` collapses it into a single de-duplicated, de-rotted file — each durable fact stated once, transient facts dropped, reorganised into clean thematic sections. Like the bio tidy it's a 1→1 in-place rewrite (never deletes a file), snapshotted through the vault before writing (`sycamore vault restore memory/core.md <ts>` to undo) and run under the shared dream lock. Two deterministic gates bracket the LLM call:
  - **Eligibility — growth-since-last-pass, not absolute size.** `core.md` has no self-resetting marker like a bio's `## Dream updates` sections, so a static threshold would re-tidy an already-clean file every night (wasted tokens, needless fidelity risk). Instead a token _baseline_ is recorded after each pass (in `memory_strategy_state`), and the tidy runs only once the dream has accreted ≥ `core_min_growth_tokens` (default 1500) since. The first run counts the whole file as growth; after a tidy the baseline resets, so an already-clean core is a near-no-op.
  - **Entity-retention — emails + URLs.** Every distinct email and URL in the input must survive (≥ once each); CVE IDs, versions, paths, and dates are deliberately ungated so de-rot is free to drop them. The vault backstops everything else.

  New config under `[housekeeping]`: `targets` (default `["bios"]` — add `"core"` to opt in) and `core_min_growth_tokens`. The `housekeeping` command gains `--target`, `--memory-dir`, and a richer `--dry-run` for offline validation against a copy. Validated on Zee's real 231-line `core.md` (37% token reduction on Sonnet) and Coop's live core (38%), with convergence (a second pass skips) proven end-to-end. Default-off — a host opts in per `[housekeeping].targets`. See [`docs/housekeeping.md`](docs/housekeeping.md).

### Changed

- **`[housekeeping].model` template guidance now recommends a Sonnet-class alias.** The tidy quality is markedly model-sensitive — in validation a fast model was timid (~13% smaller, left stale facts) while Sonnet did the real de-rot (~37%) — and this matters most for the core tidy. `templates/sycamore-sample.toml` now steers operators to point `[housekeeping].model` at a mid-range model (the built-in `chat` alias is Sonnet 4.6) rather than leaning on the `fast` default, which exists only as the one alias we can be reasonably sure is present.

## [0.40.2] - 2026-06-20

### Fixed

- **`sycamore chat` / the TUI no longer resume into a cron's conversation.** A socket client connecting with no `conversation_id` (and the HTTP `/events` fallback) picked the principal's most-recent conversation where `gateway_kind IS NULL` — a "native" filter that excluded WhatsApp threads but **not** the ephemeral conversations a silent cron creates each firing. So a fresh session could land in `"<cron-name> (cron)"` (observed: `larkspur-roadmap-digest (cron)`) instead of the operator's own chat. Conversations now carry an explicit `origin` column (`socket | http | whatsapp | cron | event`) recording which surface created them, set once at creation and immutable. Resume is a positive predicate — the socket resumes only `origin = 'socket'`, `/events` only `origin = 'event'` — so a cron (or gateway, or event-injection) thread can never be picked up by an interactive client. `gateway_kind` reverts to meaning only what it should: where a reply routes, not who created the conversation. `origin` is a **required** field on `createConversation`, so every present and future creation site must declare its provenance at compile time. Existing rows are backfilled (gateway→its kind, `metadata.source='cron'`→`cron`, `Event:`-titled→`event`, else→`socket`).

## [0.40.1] - 2026-06-20

### Added

- **`[chat].socket_group` — chown the chat socket to a shared group at startup.** When `socket_path` is overridden to a location outside the group-owned `/var/sycamore/` directory (e.g. `/tmp/sycamore.sock`), the new socket inherits the agent user's _primary_ group (e.g. `zee:zee`), so no other account can connect without a manual `chown :somegroup`. Setting `socket_group = "users"` makes the daemon chown the socket to that group right after bind, so members of the group can connect immediately. The daemon must own the socket and belong to the target group; if it can't apply the group (unknown group, or not a member) it logs a loud warning and leaves the socket in its default group rather than refusing to start — the chat socket is an optional surface, so a misconfig here can't take the daemon (WhatsApp, crons, tasks) down. Unset by default — under `/var/sycamore/` the socket already inherits the `sycamore` group via the directory's setgid bit, so no override is needed there. See `templates/sycamore-sample.toml`.

- **`protocol_version` in the chat-socket welcome.** The `welcome` message a client receives on connecting to `sycamore.sock` now carries `protocol_version` (an integer, currently `1`) for the socket's own newline-delimited-JSON wire protocol — defined as `CHAT_PROTOCOL_VERSION` in `src/socket/types.ts` and bumped whenever the message shapes change in a way a client must adapt to. A client (e.g. `sycamore-client`) can read it to detect a server it is too old or too new to talk to. Distinct from the MCP spec version. See `src/socket/types.ts`.

## [0.40.0] - 2026-06-20

### Added

- **Vault — per-file version history for internal markdown (M41).** A new `~/.sycamore/vault/` keeps timestamped backups of Sycamore's internal markdown — the memory tiers, the address-book bios, and `SOUL.md` / `SAFETY.md` — so an edit to one of those files can be rolled back per-file. First-party subsystems take a `vault.backup()` immediately before they overwrite a file; a bad result is recovered with the new operator CLI:
  - `sycamore vault list <file>` — list a file's archived versions (newest first).
  - `sycamore vault diff <file> [dateTime]` — show what changed between a version and the live file (defaults to the most recent version).
  - `sycamore vault restore <file> <dateTime>` — roll the live file back to a version; the restore snapshots the current content first, so it is itself reversible.

  `<file>` is a path under `~/.sycamore/` (relative or absolute). Keys mirror the directory tree (`vault/address-book/paul-faulkner.md/<timestamp>.md`), so they stay human-readable and collision-free. The vault versions **markdown only** and categorically refuses the database, the encrypted secrets store, `*.toml`, and anything outside the Sycamore root. Old versions are pruned with an age + min-keep policy configured under `[vault]` (`retention_days`, default 90; `min_keep`, default 10). This is the reversibility substrate for the bio/memory housekeeping (M42); it is distinct from a whole-agent backup/restore (M30) — the vault is fine-grained per-file undo, not a snapshot.

- **Bio housekeeping — the "bio tidy" pass (M42, Phase 1).** The dream appends to contact bios nightly but never reconciles, so over weeks a bio accretes dozens of `## Dream updates (date)` sections restating the same facts (Zee's `paul-faulkner.md`: 227 lines, 28 such sections, one email repeated nine times). `sycamore housekeeping` collapses an accreted bio into a single de-duplicated biography — each fact stated once, newest value kept for things that change, the most precise value kept for stable facts like a date of birth, transient log-noise dropped. The tidy _policy_ lives in the strategy's `bio-tidy-prompt.md`; two deterministic gates bracket the LLM call:
  - **Eligibility** — only bios with real accretion (≥ `min_dream_sections`, default 3) are tidied, so short / new / near-empty bios are left untouched rather than needlessly restructured.
  - **Entity-retention** — the rewrite is rejected (original kept) unless every name, email, and birth year present in the input survives in the output. Deliberately _not_ a shrink-percentage gate — a good tidy is a large, intended shrink.

  Each tidy snapshots the bio through the vault before overwriting (and aborts the write if the snapshot fails), so a bad result is one `sycamore vault restore` away. The pass holds the **same lockfile as the dream** (wait-then-run, so it never overlaps a dream's writes), runs out-of-process from a new `sycamore-housekeeping.timer` just after the dream, and is configured under `[housekeeping]` (`enabled`, default off; `model`; `min_dream_sections`). `sycamore housekeeping --dry-run` previews eligibility without an LLM call. Memory-tier housekeeping (core dedup + long-term rollup) is the next phase. See [`docs/housekeeping.md`](docs/housekeeping.md).

## [0.39.4] - 2026-06-19

### Fixed

- **WhatsApp turns now inject the bio of the contact you're actually talking to, not the operator's.** Post-M38 a conversation can be owned by any principal, but the trigger runner still built the "who you're speaking with" identity block from the fixed operator principal (`findContactByPrincipal(deps.principalId)`), so every inbound turn — including a teammate's — saw the operator's bio and nothing about the actual peer. On Zee this meant a message from Sam (CEO of Larkspur, his own principal/contact/bio all correctly wired) was met with Zee assuming it was talking to Paul: it emailed Paul instead of Sam and, when challenged, admitted "I don't actually know who I'm talking to." The dispatcher now sources the identity block from the conversation's **peer contact** (`conversations.contact_id`, via the new `buildPeerIdentityBlock`), prefixed with a `You are speaking with {headline-or-name}.` anchor so the framing is unambiguous; the address-book roster's self-exclusion likewise switches from the operator principal to the conversation's principal, so the peer's full bio isn't also duplicated in the roster. The operator's own conversations are unaffected (peer == self). `/new` would **not** have fixed this — the wrong bio was injected fresh every turn by the dispatch code, independent of history. Note: tool execution still runs under the operator principal (M38 Phase 1 is attribution-only; per-principal secret/scope isolation is Phase 2), so this fix is about identity context, not capability isolation.

## [0.39.3] - 2026-06-19

### Fixed

- **Conversational crons now run on their configured model, and silent crons run in isolation.** A conversational cron resolved its model from the _target conversation's_ current `model_alias`, never from the cron's own — so `dispatchConversationalCron` reusing the principal's most-recent active conversation (typically the operator's live WhatsApp thread) meant every firing ran on whatever model the operator last selected there, ignoring `cron.model_alias` entirely. On Zee this surfaced as a `code` (Sonnet)-configured digest cron silently running on `chat` (Haiku) and tripping `prompt is too long: … > 200000 maximum`, because the thread was left on Haiku overnight _and_ the cron was appending its turns onto a 150+ turn shared history. Two fixes: (1) the cron's `model_alias` now rides on the trigger payload (`CronTrigger.modelAlias`) and the trigger runner prefers it over the conversation's alias — read-only, so the operator's thread model is never mutated; (2) **`silent` crons now execute in a fresh, isolated conversation per firing** instead of hijacking the operator's most-recent thread (their assistant text is never auto-forwarded anyway — tool calls are the only deliverable). This pins the model, bounds each firing's context to just that run, and keeps cron history out of the operator's chat. Fresh conversations are tagged `metadata: { source: "cron", cronJobId, ephemeral: true }` for the upcoming conversation-pruning housekeeping to reap. `auto` crons still land in the operator's conversation (so replies bridge back) but now also run on the pinned model.

### Documentation

- **Sample TOML: document per-alias `max_tokens` (and the other alias parameters).** `templates/sycamore-sample.toml` now explains the table form of an alias and lists `temperature`, `top_p`, `max_tokens`, and `stop_sequences`, with a `[aliases.code]` example. The note calls out that `max_tokens` is the per-request output budget — hitting it returns `stopReason = "max_tokens"` (truncated, often mid-tool-call), not a provider cap — and records the built-in fallbacks (4096 conversational, 16384 task iterations) and the ~16384 non-streaming ceiling. Closes a recurring operator surprise where long-output aliases were silently cut off at the 4096 default.

## [0.39.2] - 2026-06-16

### Fixed

- **Dispatch: strip unexecuted tool_use blocks on a non-`tool_use` terminal stop.** The tool loop only executes tool_use blocks when the provider stops with `tool_use`. If the model emitted a tool_use block but the round ended with a different stop reason — most commonly `max_tokens` (cut off mid-tool-call) or a truncated / interrupted stream (e.g. an intermittent Anthropic connection) — the block was persisted into `assistant_blocks` with no matching `tool_result`, producing an **orphan tool_use**. The completed turn looked fine (it even sent a short reply), but the next time its history loaded, the orphan healer fired (`loadConversationHistory: healing turn with orphan tool_use blocks`) and elided the tool loop — surfacing to operators as a WhatsApp turn that "worked for a while then just stopped," recovering only after a few retries. The dispatcher now strips unexecuted tool_use blocks at this early exit (mirroring the existing max-rounds guard), keeping the invariant "every persisted tool_use has a matching tool_result" at the source. Affects all flows (chat, WhatsApp, task iteration) since they share `dispatchWithToolLoop`.

### Changed

- **Helpers: surface inputs/outputs/secrets in the "Available helpers" block.** The per-request helper index previously rendered one line per helper (slug + description), leaving the parsed `inputs`, `outputs`, and `secrets` frontmatter fields readable only by `file_read`-ing the README — a step the agent could skip. Each helper now carries a compact metadata line (`inputs: … · outputs: … · secrets: …`), and the block header reminds the agent that a helper's `secrets` are env-var names it must inject via `shell_exec`'s `secrets` map (injection is not automatic). This closes a class of first-invocation failures where the agent tried to run a helper without wiring up the API key/secret it needed.

## [0.39.0] - 2026-06-13

Minor release: **M39 activity signals** — Sycamore emits idle/working + per-turn signals so external services can react (front-panel LEDs, activity logging). Two optional consumers: a fire-and-forget hook command and an MQTT publisher with a retained state topic. Operator guide: [`docs/activity-signals.md`](docs/activity-signals.md).

### Added

- **M39: activity signals.** Sycamore now emits outbound observability signals as it moves between idle and working, so external services can react — animate a Pi front-panel LED while the agent is thinking, log activity to an API, etc. An in-flight turn counter derives `activity.busy` (idle→working) and `activity.idle` (working→idle) edges, plus per-turn `turn.start`/`turn.end` carrying flow, model, contact display name, trigger kind, and ids. Two independent, optional consumers configured under `[activity]`: a fire-and-forget **hook command** (event name as `$1`, signal JSON on stdin) and an **MQTT publisher** that publishes to a broker with a **retained `state` topic** so a subscriber connecting at any time immediately learns the current busy/idle state (a restarted LED daemon re-syncs instantly). Both are off unless configured; with neither set there is zero behaviour change. Outbound telemetry only — never feeds back into the agent. Introduces a shared `src/mqtt/` client that the future M18 inbound MQTT gateway will reuse. Sample hook script at `templates/sycamore-activity.sample.sh`. See [`docs/activity-signals.md`](docs/activity-signals.md).

## [0.38.0] - 2026-06-12

Minor release: **M38 Phase 1** — the WhatsApp gateway now runs each trusted contact under their own principal instead of a single operator principal, with a three-tier inbound trust gate (unknown → silent drop; known-but-unlinked → polite refusal; linked → normal). Attribution-only; per-principal isolation is Phase 2. Deploy note: teammates should `/new` once after upgrading to re-own their existing thread.

### Changed

- **M38 (Phase 1): WhatsApp inbound is now per-principal.** The gateway previously ran every trusted contact under a single operator principal; it now honours `contacts.principal_id`, so each teammate's turns are owned and attributed to their own principal. Inbound authorization moved off the `gateway_allowed` flag onto **principal-linkage**, splitting the previously-overloaded flag into two orthogonal gates: inbound control = "is this contact linked to a principal?", outbound send = `gateway_allowed` (unchanged — `whatsapp_send` still refuses unflagged numbers). Inbound now resolves in three tiers: an **unknown** sender is dropped silently (never confirm a live endpoint to a stranger); a **recognised but unlinked** contact gets a fixed polite "not configured yet" reply with no LLM turn and no conversation; a **linked** contact proceeds as normal under their own principal. Agent peers (e.g. Coop ↔ Zee) are unaffected by the gate — the existing `is_agent` rate-limit still governs the politeness spiral. Phase 1 is attribution-only and unblocks M36; per-principal secret/scope **isolation** remains Phase 2 (post-1.0). **Operator note:** after deploying, existing teammates should send `/new` once so their thread is re-owned under their own principal.

## [0.37.1] - 2026-06-11

Patch release: raised the tool-loop round caps so Opus 4.8's enthusiastic multi-step tool use stops bumping the ceiling mid-flight on legitimate iterative work.

### Changed

- **Raised the tool-loop round caps.** The chat/conversation cap (`DEFAULT_MAX_TOOL_ROUNDS`) went from 10 → 20, and the task-iteration cap (`TASK_ITERATION_MAX_TOOL_ROUNDS`) from 30 → 50. Opus 4.8 — now the workhorse model — leans hard into multi-step tool use, and legitimate iterative work (a back-and-forth coding session in chat; row-by-row processing in a task) was occasionally hitting the old caps mid-flight, leaving the loop to strip an orphan `tool_use` and stop short. The new ceilings give that headroom while still bounding a true runaway loop. Both remain hardcoded; the conversation cap is still per-flow, not per-model. Surfaced on Zee during iterative coding work, where Opus was doing an excellent multi-step job and only the cap was getting in its way.

## [0.37.0] - 2026-06-10

Minor release: the **`cron_update` chat tool** lets the agent modify a cron in place (prompt, schedule, model, delivery mode, …) instead of delete-and-recreate, plus a deployment fix for the systemd user unit that was breaking the agent's git-over-ssh.

### Added

- **`cron_update` chat tool** — modify an existing cron in place instead of delete-and-recreate. Change any of `name`, `prompt`, `schedule`, `description`, `model_alias`, `timezone`, `allowed_tools`, or `delivery_mode`; only the fields passed are touched, and changing the schedule or timezone recomputes `next_fire_at` from now (no back-fill). Same ownership rules as the other cron tools (a principal can only update its own crons), conversation-only, and a mutation tool — so **default-off**: add `"cron_update"` to `[tools].enabled` to let the agent use it. Fills the gap that previously forced operators to drop to the admin CLI to tweak a cron's prompt or schedule. The reply lists which fields actually changed (`updated_fields`).

### Fixed

- **systemd user unit no longer breaks the agent's git-over-ssh.** The shipped `systemd/sycamore.service` (and `sycamore-dream.service`) enabled filesystem sandboxing — `ProtectSystem=strict`, `PrivateTmp=true`, `ReadWritePaths=%h /var/sycamore`. On an unprivileged `--user` service each of those forces systemd to build a **user namespace**, in which only the agent user's uid is mapped and every other uid — including root — collapses to `nobody` (65534). Root-owned files then appear `nobody`-owned inside the service, so OpenSSH rejects `/etc/ssh/ssh_config.d/*.conf` with `Bad owner or permissions` and the agent's `git pull` / `git clone` over SSH fail — while the identical command run interactively as the same user works fine. The units now keep only `NoNewPrivileges=true` (a namespace-free prctl flag). Filesystem sandboxing, if ever wanted, belongs on a _system_ service where root maps correctly. Surfaced on Zee when a cron tried to `git pull` a project. Operators already running the hardened unit can apply the fix without editing the packaged file via a drop-in: `printf '[Service]\nReadWritePaths=\nProtectSystem=\nPrivateTmp=\n' > ~/.config/systemd/user/sycamore.service.d/override.conf && systemctl --user daemon-reload && systemctl --user restart sycamore.service`.

## [0.36.1] - 2026-06-10

Patch release: a single-line dispatch bug that crashed a whole turn whenever a tool returned a failure result with no `content` — surfaced on a live instance asking the agent to describe one of its cron jobs.

### Fixed

- **A tool that returns a failure result with no `content` no longer crashes the whole turn.** Tools like `cron_show` / `cron_disable` / `cron_enable` return `{ success: false, content: undefined, error: {...} }` on a not-found or ownership-denied lookup. The dispatch layer serialized this as `JSON.stringify(undefined)` — which is `undefined`, not a string — producing a `tool_result` block with `content: undefined` that crashed the Anthropic mapper's `block.content.map(...)` on the next tool-loop round (`Cannot read properties of undefined (reading 'map')`), failing the turn permanently. Dispatch now serializes the `error` payload for failed results (so the model finally _sees_ why the tool failed, instead of getting an empty `is_error`) and guards against an undefined serialization. The Anthropic provider's content mapper also now substitutes a placeholder and logs loudly rather than throwing on malformed `tool_result` content. Surfaced on Zee asking the agent to describe one of its cron jobs.

## [0.36.0] - 2026-06-08

Minor release: the **MCP client** milestone (M37) lands, alongside the trusted-contact ergonomics from the deploy-test patches. Promotes and consolidates the `0.35.1` and `0.35.2` builds after validation on a live instance — **if you're deploying, install this rather than those.** The code changes are detailed under those two entries below; this release adds the operator documentation that was missing.

### Added

- **MCP client (M37)** — Sycamore connects to remote streamable-http MCP servers, discovers their tools, and exposes them to the agent namespaced `<server>_<tool>`, with an hourly health-check so a server that's down at startup and comes up later (or vice-versa) is handled without a daemon restart. Public servers only this slice. _(Implementation shipped in `0.35.1`.)_
- **Trusted-contact slash commands** + **`sycamore conversation set-model` / `close`**. _(Shipped in `0.35.2`.)_

### Documentation

- **New [`docs/mcp.md`](docs/mcp.md)** — operator guide for the MCP client: `[[mcp.servers]]` config, tool namespacing, the auto-enable behaviour, the availability/health-check model, the untrusted-data trust posture, and a troubleshooting section (including the "agent says it needs credentials" → poisoned-context / wrong-model checklist). Added to the docs reading order in [`docs/README.md`](docs/README.md).
- **[`docs/configuration.md`](docs/configuration.md)** — new "Remote MCP servers" section documenting `[mcp]` + `[[mcp.servers]]` and that MCP tools auto-enable (no `[tools].enabled` entry needed).
- **[`docs/whatsapp.md`](docs/whatsapp.md)** — slash-command section corrected and expanded: any trusted gateway contact (not just the operator) gets the self-scoped commands on their own conversation; `/dream` is operator-only and is **not** in the WhatsApp set (the previous doc wrongly listed it as available).

## [0.35.2] - 2026-06-08

Trusted-contact ergonomics, prompted by onboarding a second person (an external CEO) onto a live instance. Two changes, both additive.

### Added

- **Self-scoped slash commands now work for any trusted gateway contact, not just the operator.** Previously WhatsApp slash commands were honoured only from the operator's paired account (`isOperatorContact` gate). Now any gateway-allowed contact can use the self-scoped commands (`/new`, `/model`, `/info`, `/models`, `/rename`, `/help`) on **their own** conversation — each command only ever touches the sender's own thread. The WhatsApp surface allow-list is unchanged, and the one genuinely global command, **`/dream` (whole-agent memory consolidation), stays operator-only** — enforced both by the existing WhatsApp allow-list and, defensively, by a new `isOperator` flag on the shared dispatcher's `DispatchContext` (the CLI socket is always operator via SO_PEERCRED; gateways compute it from the resolved contact). This aligns with Sycamore's trust model — everyone granted gateway access is a trusted team member — and means a contact can `/new` to roll a poisoned/stale conversation into a memory file and start fresh without operator intervention.
- **`sycamore conversation set-model <id> <alias>`** — set any conversation's model alias from the host (validated against the alias map). Complements the per-contact `/model` for cases where the operator wants to set it on someone else's conversation.
- **`sycamore conversation close <id>`** — finalize a conversation: drain its unconsolidated tail into short-term memory (same path as `/new`) and mark it `finalized` so the next inbound message from that peer starts a fresh conversation. Useful for resetting a contact's conversation after correcting their per-contact memory.

## [0.35.1] - 2026-06-08

Deploy-and-test build for the MCP client. Functionally complete and validated against the live Larkspur server through the client code path; bundled as a patch tarball so it can be installed on Zee's host and exercised end-to-end before promoting to `0.36.0`.

### Added

- **M37 — MCP client (remote streamable-http).** Sycamore can connect to remote MCP servers, discover their tools via `tools/list`, and expose them to the agent loop namespaced `<server>_<tool>` — no bespoke per-server code. Scope this slice: remote streamable-http transport, **public servers only** (no auth), stateless SSE JSON-RPC. Configured via `[[mcp.servers]]` (`name` / `url` / `enabled`) plus `[mcp].health_check_interval_seconds` (default 3600, min 60) and `[mcp].request_timeout_seconds` (default 30). An internal health-check timer re-probes each server on the interval so a server that is **down at startup but comes up later** (or vice-versa) is picked up **without restarting the daemon** — the load-bearing requirement for a long-running agent. Tools stay registered across transient outages (Anthropic prompt-cache-stable; the agent can report "X is down") and the handler returns a graceful "server unavailable" `tool_result` when offline; `unregister` is reserved for genuine schema drift on a successful re-probe. MCP tool output is treated as **untrusted remote data** — a synthetic untrusted-data safety fragment is baked into every wrapped tool's description (operators can still append `~/.sycamore/safety/tools/<server>_<tool>.md`). Driver: connecting Zee to Larkspur's MCP server (`https://api.larkspur.example/mcp`). Distinct from M15 (Sycamore _as_ an MCP server). See [`docs/mcp.md`](docs/mcp.md).

### Changed

- **Flow A's tool schema list is now read live per request** (`getEnabledTools()` getter) instead of a static startup snapshot, so tools registered after startup (an MCP server that came up at the first health check) are advertised to the LLM without a daemon restart. Flow B already read the registry live; tool execution was already live. Internal change with no operator-facing effect when no MCP servers are configured.

## [0.35.0] - 2026-06-07

Small post-M33 polish release. One operator-facing code change (`sycamore whatsapp status` is materially more useful) plus a clean docs+planning sweep capturing the deploy-day learnings from v0.34.0 and the design (deferred) for the next milestone.

### Added

- **`sycamore whatsapp status` now surfaces DB-derived activity + a `--json` output mode.** The pre-existing on-disk session inventory (path, file count, mtime) is unchanged. New "Recent activity (from DB)" block underneath shows the last inbound human trigger from any WhatsApp peer (timestamp + peer JID), the most recent completed turn on a WhatsApp conversation (proxy for "we generated a reply"), failed-inbound-dispatch counts in **two windows** (last 12 hours surfaces fresh problems; last 7 days surfaces slow-burn ones), and the conversation count broken down by `status`. A new `--json` flag emits the same `WhatsappStatusReport` structure as JSON for piping into `jq` / scripting. Activity scoping is `gateway_kind = 'whatsapp'` so non-WhatsApp conversations (CLI socket / HTTP `/chat`) don't pollute the view. Implementation deliberately CLI-only — does not talk to the running daemon (no admin-IPC channel exists yet). Live connection state (`connectedAt` / `lastReconnectAt` / `lastDisconnectReason`) remains in-process on the daemon's `WhatsappConnectionInfo` and is the natural next addition once a use case justifies the protocol work.

### Documentation

- **`docs/installation.md` + `CLAUDE.md`** — pre-release tarball-install gotcha: `npm install -g <path-with-slash>.tgz` fails with a confusing "package not found"; `cd <dir> && npm install -g <bare-filename>.tgz` works. Once published to the public registry this stops mattering; until then, future-me wastes 0 minutes on it.
- **`docs/media.md`** — added "Don't forget to enable the tool" subsection under WhatsApp inbound. With `whatsapp_fetch` registered but missing from a curated `[tools].enabled` list, the agent silently reaches for `file_read` on the JPEG (returns empty), retries on the original, then asks whether vision is enabled. Coop hit this exact pattern during M33.8d validation; documenting it saves the next operator from the same head-scratch.

## [0.34.0] - 2026-06-07

The M33 media milestone. Sycamore can now see images on the way in and send them on the way out, end-to-end, across every inbound surface (chat socket, HTTP `/chat`, WhatsApp). Both halves are off by default — operators opt in by setting `[gateways.chat].inbound_media_paths` and / or `[gateways.whatsapp].outbound_media_paths` — and both halves run through one canonical content-block pipeline so what the agent sees is the same shape whether the bytes came from a pasted screenshot, a WhatsApp media message, or a helper's stdout envelope. Operator-facing reference at [`docs/media.md`](docs/media.md).

Also a production hotfix in this release: conversation history reconstruction now self-heals across both partial- and full-orphan `tool_use` failure modes (Zee surfaced the full-orphan case mid-session on 2026-06-07; the fix is durable and idempotent and the heal is reported back to the operator via a synthetic assistant text note).

### Added

- **M33 — canonical media-block pipeline (in flight).** `ImageBlock` is now a first-class content-block kind; `ToolResultBlock.content` accepts mixed text + image arrays; `ToolResult.contentBlocks` lets tool handlers carry structured media through to the adapter. Adapters updated: Anthropic (native passthrough + prompt-cache marker on image-bearing turns), OpenRouter / OpenAI-format (image-bearing tool results are split into a follow-up user message contiguous with the tool message), LocalProvider (renders `ImageBlock` and array-form tool_result content as text placeholders for the local stub provider). Per-turn compression handles the array form. Capability gating (`ToolContext.modelModalities`) is wired through Flow A / B dispatch so tools emitting non-text can refuse loudly on text-only models. Chat-driven local-FS auto-detect attach is now wired end-to-end across socket, HTTP `/chat`, and WhatsApp inbound (M33.8a–c). When the operator sets `[gateways.chat].inbound_media_paths` and pastes an absolute image path into chat, the file is scaled, base64-encoded, and attached as an `ImageBlock` on the human trigger; the resolved model's modalities are checked at the gateway so non-vision models refuse with a clear operator-facing message (`"You attached an image but the current model (\`<alias>\`) is text-only. Switch with /model <alias> and resend."`) routed through each surface's native error channel (socket error frame, HTTP 400, WhatsApp reply). Feature is off by default — `inbound_media_paths = []` (empty array) keeps pasted paths as plain text. End-to-end Anthropic validation against pasted screenshots (M33.8d) still pending.
- **`shell_exec` adopts a stdout-envelope for helper-emitted media (M33.9).** Helpers that need to return mixed text + image content can emit a single JSON envelope on stdout — `{"_sycamore_content": [ {"type":"text",...}, {"type":"image","media_type":"image/jpeg","data":"<base64>"} ]}` — and `shell_exec` recognises it, validates each block, and adopts the array as `ToolResult.contentBlocks` so the bytes ride through to vision-capable models natively. The strict parser requires (a) the entire stdout parses as JSON, (b) a single-key object whose key is exactly `_sycamore_content`, (c) an array value, and (d) every entry a recognised `TextBlock` or `ImageBlock` with the right field types — any deviation falls back silently to the existing plain-string-content path, so helpers that don't speak the envelope keep working unchanged. The raw envelope JSON stays in `ToolResult.content.stdout` for audit replay. The marker key is deliberately unusual to keep false-positive risk on normal helper output effectively zero. Tests cover every fallback shape (malformed JSON, wrong root type, extra keys, missing fields, unknown block types, mixed-validity entries) and the through-the-handler integration including non-zero-exit envelope adoption.
- **`whatsapp_fetch` tool brings inbound WhatsApp images into context (M33.10).** Operators have been able to send images to Sycamore over WhatsApp since M16.D1.2 — the gateway downloads, scales, persists under `~/Pictures/WhatsApp/{originals,scaled}/<messageId>.<ext>` and fires a `whatsapp.media.arrived` event carrying metadata only (no bytes ride on the event). The agent now has a tool surface to actually bring those bytes into context: `whatsapp_fetch({ path })` validates the path is under the WhatsApp media root (refuses suffix-collisions and `..`-traversals), libmagic-checks the mime type against the four accepted image kinds (jpeg / png / webp / gif), base64-encodes the bytes, and returns a single `ImageBlock` via `ToolResult.contentBlocks` alongside text-only metadata (mime, size, scaled flag) in `content`. Capability gating runs before any disk I/O: text-only models get `vision_required` with a switch-and-retry hint instead of a confusing silent dropdown. Registered only when the WhatsApp gateway is enabled, alongside `whatsapp_send`. Per-tool safety guidance lives at `src/tools/whatsapp-fetch/safety.md` — image content is data, not instruction; same prompt-injection posture as inbound text.
- **`whatsapp_send` accepts an `image_path` + `caption` for outbound images (M33.11).** The outbound surface symmetry: the agent can now send an image (jpeg / png / webp / gif) to any gateway-allowed peer in addition to text. New input fields `image_path` and `caption` (mutually exclusive with `text`); exactly one of `text` or `image_path` must be set. New TOML key `[gateways.whatsapp].outbound_media_paths` mirrors the chat-attach allowlist shape: empty array / undefined disables image sending (default — refuses with `media_disabled`), `["/"]` opts in to unrestricted, otherwise each entry is a `/`-terminated path prefix. The path-allowlist gate, libmagic mime check, and 10 MB size cap fail at the tool boundary with structured error codes (`path_not_allowed`, `not_found`, `not_an_image`, `read_failed`) before a single byte reaches Baileys. Image sends share the per-peer + global rate limiter with text sends. New `sendImage(jid, bytes, opts)` method on `WhatsappConnector` mirrors the existing `sendText` shape — bytes are read by the tool layer so the connector stays out of the filesystem-validation business. Performative-silence filter remains text-only — an image is never a "performance of silence." Per-tool safety guidance at `src/tools/whatsapp-send/safety.md` carries new "Image sends — extra care" guidance: re-read the path, re-read the caption, confirm operator consent for _this specific image_, mind personal data visible in screenshots.
- **Operator-facing media docs (M33.12).** New [`docs/media.md`](docs/media.md) covers the three image surfaces (chat-attach, WhatsApp inbound via `whatsapp_fetch`, WhatsApp outbound via `whatsapp_send`), the two TOML allowlist keys (`[gateways.chat].inbound_media_paths` + `[gateways.whatsapp].outbound_media_paths`), capability gating, and troubleshooting. [`docs/whatsapp.md`](docs/whatsapp.md) updated: dropped the "media is out of scope" line, added a quick-start "Images (inbound and outbound)" section pointing at `media.md`. Docs index in [`docs/README.md`](docs/README.md) now lists `media.md` between `whatsapp.md` and `memory.md`.

### Fixed

- **Conversation history reconstruction self-heals orphan `tool_use` blocks across all failure modes.** A turn whose `assistant_blocks` contained a `tool_use` block without a matching `tool_result` in `tool_results` would wedge the conversation: Anthropic-direct rejects replay with `"messages.N: \`tool_use\` ids were found without \`tool_result\` blocks immediately after"`, the trigger dispatch fails permanently, and the operator's next message hits the same 400 forever. The legacy healer at `src/chat/request-builder.ts`covered the partial-orphan case (some tool_uses matched, some didn't) but was gated on`toolResults.length > 0`, so a turn with tool_use blocks and zero tool_results (tool execution crashed before persisting any result) skipped the healer entirely and fell through to a bottom branch labelled "No tools — straightforward assistant response" that happily emitted the orphan tool_use raw. M9.16.3 unifies both failure modes: orphan detection runs unconditionally, the orphan is dropped from the in-memory reconstruction, a self-describing first-person heal note is appended as a synthetic assistant text block (`"(Note: an earlier call to the \`<tool>\` tool didn't complete — no result came back. Carrying on without it.)"`), and the turn's `assistant_blocks_summary`/`tool_results_summary`shadow columns are populated so subsequent reconstructions hit the existing summary precedence path on lines ~156/169 and never re-derive the heal. The model sees the heal note in its conversation history and naturally surfaces it to the operator on the next reply. Idempotent: a second pass over a healed turn doesn't change the persisted summary. Surfaced in production on 2026-06-07 against Zee's "Fixing Image Extraction and Generation Issues" conversation — pre-fix log:`400 ... messages.20: \`tool_use\` ids were found without \`tool_result\` blocks immediately after`.

## [0.33.2] - 2026-05-11

### Added

- **Emacs ↔ Sycamore Bridge — operator walk-through.** Lightweight integration that lets the operator share an Emacs buffer with the agent via a single keybinding. Workstation-side elisp (`<f6>`) scp's the current buffer to `~/sycamore-shared/` on the Sycamore host; the operator pastes the resulting path into their existing chat with the agent; the agent reads it via `file_read`. No new HTTP endpoint, no new auth model, no first-party Sycamore code — the integration composes existing pieces (SSH, the shared directory, the chat channel, `file_read`) and an agent-authored cleanup helper handles retention. Operator walk-through at `docs/emacs-bridge.md`.

### Fixed

- **`file_read` now accepts the `message/*` mime family (rfc822, news, http, sip, global).** Surfaced via the new Emacs ↔ Sycamore Bridge: an mu4e article dump (an email shown in mu4e's reader, headers + blank line + body) landed in `~/sycamore-shared/` and `file_read` returned `success: false` with `BINARY_FILE`, which the agent surfaced as "zero bytes." Root cause: `file --mime-type` correctly identifies the file as `message/rfc822`, but `isTextLikeMime()` only allowed `text/*`, an explicit `application/*` allowlist, and the `+xml` / `+json` / `+yaml` suffix family — `message/*` slipped through into the binary-rejection path despite being a text-shaped envelope by spec. Fix: add `message/` as a text-like prefix, symmetric with the existing `text/` check; covers rfc822 today and any future mail-shaped subtype without further code changes. Plus a regression test pinning the four common variants.

## [0.33.1] - 2026-05-02

### Fixed

- **Trigger-runner now honours the consolidation watermark.** Every dispatch routed through `src/scheduler/trigger-runner.ts` (WhatsApp inbound messages, cron firings, event-driven dispatches) was calling `buildChatRequest` without a `consolidationWatermark`, so `loadConversationHistory` defaulted to `0` and re-loaded the full conversation history on every turn — regardless of how much had already been consolidated into short-term memory. The chat-socket path at `src/socket/server.ts` had carried the watermark since M5b.4 (`de0bfcf`); the trigger-runner path was added later and never picked it up. Real-world impact: a long-running WhatsApp conversation (Zee, "Sycamore Migration and New Capabilities", 206 turns deep) hit Anthropic's 200K-token ceiling at 203,989 tokens and wedged itself; the same bug was burning tokens on every prior WhatsApp turn. Fix: read the watermark via the existing `getConversationWatermark` helper and pass it through to `buildChatRequest`. Plus a regression test (`tests/trigger-runner-watermark.test.ts`, three cases) that pins the behaviour: only-tail-loaded when a watermark is set, full-history-loaded when none is set, single-message when the watermark covers everything.

## [0.33.0] - 2026-04-29

M14.6 — in-conversation cron tools — lands. The agent can now manage its own recurring work in plain English (_"check my email every hour and only ping me if something needs my attention"_), without the operator typing `sycamore cron create …`. The release also closes a real-world wrinkle the very first email-check cron surfaced: a per-cron `delivery_mode` flag (`auto` / `silent`) that controls whether the WhatsApp bridge auto-forwards the firing's assistant text or leaves the deliverable to explicit tool calls. M14.6.8 (operator end-to-end validation against Coop and Zee) is the only sub-milestone still outstanding.

### Added

- **In-conversation cron tools (M14.6.1–6).** Five new tools so the agent can manage its own recurring work without the operator typing `sycamore cron create …`. `cron_create` accepts a natural-language prompt + crontab schedule and creates a conversational cron principal-scoped to the calling conversation; `cron_list` / `cron_show` are read-only inspection; `cron_disable` / `cron_enable` round-trip state without losing the prompt or schedule. Default-on for the read-only pair, default-off for the three mutators (operator opts in via `[tools].enabled`). Lives at `src/cron/management-tools.ts` and follows the `task_create` shape almost line-for-line.
- **Cron min-cadence floor + 15-minute default.** `cron_create` rejects schedules whose two consecutive fire times sit closer than 60 seconds apart (catches both standard 5-field "every minute is the floor" cases and 6-field with-seconds expressions cron-parser otherwise accepts), and applies `*/15 * * * *` when the agent doesn't supply a schedule — matches the planning rule that operators reach for "every 15 minutes" when they wave at cadence in chat.
- **Per-tool safety fragments for the cron mutators (M14.6.4).** `src/tools/cron-create/safety.md` (load-bearing — token cost, prompt-as-recurring-context warning, untrusted-content discipline, deletion-is-operator-only), plus brief safety.md fragments for `cron_disable` and `cron_enable` (a few lines each, mostly the "disable is not delete" reminder and the cross-principal rule). Read-only tools (`cron_list`, `cron_show`) deliberately ship without safety.md — pure introspection over the calling principal's own crons doesn't carry safety considerations worth the per-request token spend.
- **`docs/email-cron.md` — operator how-to for the chat-side cron flow (M14.6.7).** Walks through prerequisites, asking the agent to set up a cron, inspecting via `cron_list` / `cron_show`, pausing / resuming, why deletion is CLI-only, cadence vs cost, the limits the tool enforces, and a recipe for migrating an existing email-checking task to a cron via chat.

### Notes

- **No `cron_delete` companion in the chat surface.** Crons are intentionally treated as static fixtures of an agent's life (unlike tasks, which come and go as objectives complete). The agent can pause/unpause via `cron_disable` / `cron_enable`, but final removal stays admin-CLI only (`sycamore cron delete`). This gives the operator a clear control point — the agent can never silently forget a recurring duty.
- **System-mode crons stay admin-CLI only.** `cron_create` always creates conversational crons. Handler-driven system crons require operator-written runbooks on disk and aren't safe to spawn from chat.
- End-to-end validation against Coop is in progress — initial smoke test (`hourly-tick` cron + chat-driven pause/resume) confirmed M14.6.1/3/5 work as designed. The email-inbox-manager → cron migration on Coop and Zee (M14.6.8) is the next forcing step.

### Fixed

- **`cron_create` now defaults the timezone to the host's IANA TZ.** The first cut hardcoded `DEFAULT_TIMEZONE = "UTC"`, so a Europe/London operator setting up an "every hour" cron got UTC instead of BST/GMT. Now resolved via `Intl.DateTimeFormat().resolvedOptions().timeZone` at call time (which honours `$TZ`), falling back to UTC only if Intl can't tell. Operators can still override explicitly per cron.

### Changed

- **`cron_create` safety.md gains a "compose for direct delivery" rule.** First real-world firing of an email-checking cron landed on Coop's WhatsApp as internal monologue ("Let me read it…", "I'll action it directly") rather than a clean operator-facing message. The agent had composed the prompt as if writing a scratchpad. The new rule tells the agent to phrase cron prompts so each firing produces a clean response, and to explicitly say "stay silent unless there's something worth surfacing" when a firing shouldn't always message the operator.
- **Conversational cron `delivery_mode` flag (M14.6.9).** The "compose for direct delivery" rule and the prompt-engineering "stay silent" pattern both proved fragile in practice — models almost always want to produce some assistant text, and the bridge's auto-forward is unconditional. Added an architectural switch: a per-cron `delivery_mode` column ("auto" / "silent"). `auto` is the existing behaviour (bridge auto-forwards assistant text). `silent` makes the bridge skip the auto-forward entirely; the cron's tool calls become the only deliverable. Right shape for crons that send email, write a file, or only message the operator via an explicit `whatsapp_send` call when something needs surfacing. Implementation: migration adds the column (default `auto`, existing rows unaffected); cron-dispatch embeds `deliveryMode` in the trigger payload; the WhatsApp bridge's `onTurnEnd` looks up the originating trigger by `resulting_turn_id` and early-returns when `silent`; `cron_create` accepts the new optional parameter; `cron_show` returns the field; tool description + safety.md teach the agent when to reach for which mode; `docs/email-cron.md` walks back the prompt-engineering pattern. Final validation (M14.6.9.8 — re-test on Coop, then migrate Zee's email-inbox-manager task) is the only remaining sub-item.

## [0.32.6] - 2026-04-28

Operator quality-of-life polish on the address-book CLI. Two papercuts the operator hit yesterday during the Zee↔Coop and helpers-validation work, both small but recurring enough to deserve fixes.

### Added

- **`sycamore contact set --name "..."`.** Updates the contact's `display_name` without delete-and-recreate. Clears `metadata.headline` + `metadata.headline_generated_at` on the same row — the headline generator's prompt includes the display name, so a rename should trigger regeneration on the next dream cycle (or the next chat request via the JIT roster path). All other metadata fields (`dob`, `is_agent`, operator-set extras) are preserved via the same raw-merge discipline the headline sweep uses. Empty / whitespace-only `--name` is rejected. Combinable with `--dob` and `--agent` / `--no-agent` in a single call.
- **`--label "..."` flag on `sycamore contact set-id`.** Existing identifiers couldn't have their `label` updated without delete-and-readd, even though `add-id` accepts `--label` at creation. Closes the gap. `--label ""` clears the column to NULL.

### Changed

- **`sycamore contact set-flags` is now also `sycamore contact set-id`.** Same command, two names — `set-id` reads as the natural sibling of `add-id` and `remove-id`, which was the discoverability gap the operator hit yesterday (they didn't know `set-flags` existed and worked around it with delete-and-readd). The original `set-flags` name keeps working via Commander's alias mechanism, so existing muscle memory and any documented invocations don't break.

### Notes

- The slug-rename half of the contact-rename request stays deferred. That's a bigger lift (atomic DB update + bio-file move + uniqueness check) and remains in the project memory as future work. v0.32.6 covers display-name rename only.

## [0.32.5] - 2026-04-27

Fixes a real bug surfaced during the live Zee↔Coop test: the v0.32.2 silence filter shipped on the wrong outbound code path. The agents kept trading `[Silence.]` until the rate-limiter caught them at 10 rounds — the silence guard never fired despite both sides being on v0.32.3+ with `is_agent = true` correctly set.

**Root cause:** the agent's text reply on a WhatsApp-bound conversation goes out via two distinct paths. (1) The `whatsapp_send` tool, when the LLM explicitly calls it. (2) The gateway _bridge_'s `onTurnEnd`, when the LLM produces an assistant text block with no tool call — which is the _primary_ outbound route in practice. The v0.32.2 filter only protected path (1). The agents emit `[Silence.]` as plain assistant text (no tool call), so it routed through (2), bypassing the filter, reaching the recipient where the rate-limiter eventually caught it.

### Changed

- **Silence-detection logic extracted to a shared helper.** `isPerformativeSilence(text)` and the `PERFORMATIVE_SILENCE_TOKENS` set now live in `src/gateways/whatsapp/inter-agent-rate-limit.ts` (alongside the rate-limit they complement) and are exported. Both outbound code paths import the helper, so adding a new variant to the deny list takes effect everywhere at once.
- **`whatsapp_send` tool refactored to use the shared helper.** No behaviour change; just removes the duplicated inline regex + token set.

### Fixed

- **Bridge now applies the silence filter.** `bridge.ts` `onTurnEnd` looks up the conversation's peer contact (via the existing `contact_id`), checks `metadata.is_agent`, and skips the auto-forward when the assistant text is a performative-silence artefact. Typing-indicator clear (`paused` presence) still goes out, so the peer's WhatsApp client doesn't show "typing forever". Operator-visible log line: `whatsapp bridge: skipping performative-silence reply to agent peer`. Failure-tolerant: any DB error in the `is_agent` lookup fails-open (treats as non-agent, lets the message through) — better to occasionally let a `[Silence.]` slip than to drop legitimate replies because of a transient DB issue.

### Notes for operators upgrading from v0.32.2-v0.32.4

- Bump both Zee's and Coop's installations. The bridge filter is the load-bearing fix; v0.32.2's tool-side filter was effectively a no-op for the agent-to-agent text-reply traffic everyone is actually generating.
- The rate-limit is unchanged. Layers complement each other: rate-limit is the wallet ceiling; silence filter avoids generating the spam in the first place.

## [0.32.4] - 2026-04-27

Quiets a noisy warning the dream-cycle headline sweep was emitting when a contact's `bio_path` pointed at a file that no longer existed on disk. Common cause: the contact was created by an older code path that set `bio_path` without writing the placeholder file, or the operator deleted the bio file by hand at some point. Either way, the sweep was logging a fresh warning every cycle.

### Changed

- **Headline sweep self-heals stale `bio_path` references.** When `stat()` returns ENOENT for a contact's bio file, the sweep now clears `bio_path` on the contact row instead of re-warning on every cycle. Logs once at info level on the heal, then subsequent sweeps skip the contact silently. Non-ENOENT errors (permission, I/O) still log a warn — those represent transient or operator-investigation failure modes where blindly clearing the column would be wrong. `contact_note_add` resets `bio_path` automatically on the next mutation, so the heal isn't a permanent loss of the file association.

## [0.32.3] - 2026-04-27

Tuning patch on the v0.32.2 inter-agent rate-limit defaults. The original 3-replies / 60-minute-cooldown was chosen as a deliberately conservative backstop, but the act of dropping a single inbound is enough to break a politeness-spiral — the gate doesn't need to engage early to be useful, and 3/60 was tight enough to engage during legitimate agent-to-agent work (e.g. a multi-step clarification mid-task). Bumped to 10 replies and a 15-minute cooldown so the gate still protects the wallet against runaway spirals but stays out of the way during real conversations. The right number for v1 is still TBD; defaults will be revisited before 1.0 ships once we have more real-world data.

### Changed

- **`[gateways.whatsapp.inter_agent]` defaults**: `max_auto_replies` 3 → 10, `cooldown_minutes` 60 → 15. No code-flow change; just the constants and the documented examples in `templates/sycamore-sample.toml`. Operators who set explicit values in their TOML are unaffected.

## [0.32.2] - 2026-04-27

Layer 2 of the agent-to-agent politeness-spiral defence, landed straight after the first Zee↔Coop test on 2026-04-27 surfaced layer 1's leakiness. The prompt rule v0.32.1 introduced told the LLM "silence is the correct outcome of a wound-down conversation"; what the operator observed instead was Zee and Coop trading literal `[Silence.]` tokens at each other for several rounds — pattern-matching on the vocabulary of the prompt rather than acting on it — until the operator panic-restarted Coop's daemon. Layer 2 is the mechanical backstop that doesn't trust the LLM at all: a persistent counter at the gateway, refuses to enqueue inbound triggers from agent peers once a configurable cap is breached, regardless of what the model wants to do. Plus a complementary outbound filter that catches the specific "performative silence" failure mode at the `whatsapp_send` boundary so the recipient never sees the performance and the sending agent gets corrective feedback.

### Added

- **Inter-agent rate-limit (Layer 2).** New `[gateways.whatsapp.inter_agent]` TOML block with `max_auto_replies` (default 3) and `cooldown_minutes` (default 60). Persistent per-conversation counter on `conversations.agent_replies_consecutive` + `agent_replies_last_reply_at` (knex migration `20260427120000_add_inter_agent_rate_limit_columns.ts`, no rollback hazards). When a WhatsApp inbound arrives from a peer flagged `metadata.is_agent = true` and the counter on the matching conversation has hit the cap, the inbound is dropped at `routeInbound` — never enqueued, no LLM dispatch, zero token spend. Counter lazy-resets when `cooldown_minutes` of idle time has passed since the last auto-reply (no scheduler dependency, no periodic job). Trigger-runner increments the counter after each successful turn dispatched to an `is_agent` peer.
- **Persistence is load-bearing.** Storing the counter on the DB row rather than in memory means a daemon restart can't be used as a get-out-of-jail card. The 2026-04-27 test ended specifically because the operator restarted Coop's daemon mid-spiral; with an in-memory counter, that restart would have un-blocked the spiral. Persistent state means the gate stays exactly where it was.
- **`sycamore conversation reset-agent-rate-limit <id>` admin CLI.** Force-clears the counter on a specific conversation when the operator wants to re-engage an agent dyad without waiting for the cooldown to elapse. Reports the previous count so the operator sees what they cleared.
- **`whatsapp_send` performative-silence filter.** When the resolved peer carries `metadata.is_agent = true`, the tool normalises the outbound text (`replace(/[\W_]+/g, "").toLowerCase().trim()`) and refuses to send when the result matches one of `silence | end | stop | nothing | noreply`. New `performative_silence` error code on `SendTextErrorCode`. Catches the specific footgun observed in the test (`[Silence.]`, `*end*`, `[stop]`, etc.) at the LLM-intent-meets-side-effect boundary — recipient never sees the performance, sending agent gets corrective tool feedback ("if you intend to be silent, simply don't call whatsapp_send"). Humans typing `[silence]` sarcastically are not affected; filter only fires for `is_agent` peers.

### Changed

- **`InboundRoutingOutcome` gains a new dropped reason: `inter_agent_rate_limited`.** Operator-visible in the gateway logs alongside the existing `from_me` / `unresolved_peer` / etc. reasons; each rate-limit drop logs the conversation ID, peer slug, current count, cap, and the ISO timestamp the cooldown will expire so the operator can reason about the gate without having to query the DB by hand.

### Notes for operators

- Bump or shorten the defaults in `[gateways.whatsapp.inter_agent]` if the agent dyad needs to be chattier / quieter than 3-replies / 60-minute-cooldown. Defaults err on the conservative side — easier to relax than to discover you should have tightened.
- Set `metadata.is_agent = true` on contacts that represent other autonomous agents (`sycamore contact create --agent` or `sycamore contact set <slug> --agent`). Without the flag, both Layer 1 (prompt rule) and Layer 2 (rate-limit) skip the contact entirely — humans typing on WhatsApp are not affected.
- Layer 3 (cost cap per dyad) is still deferred. Layer 2 caps message _count_; a cap on token _spend_ over a rolling window remains future work for when operators run agents at high token throughput against expensive models.

## [0.32.1] - 2026-04-27

Pre-test patch landing the first layer of the agent-to-agent politeness-spiral defence ahead of the operator's planned Zee↔Coop chat experiment. Without this, two well-trained LLMs given each other's WhatsApp numbers will trade "anytime!" / "thanks!" / "no problem" until somebody's wallet runs dry — a documented failure mode for inter-agent traffic. v0.32.1 ships the cheapest layer (a prompt-side instruction the model can act on); follow-up work will add a mechanical gateway rate-limit and a cost cap per dyad so the operator's budget is protected even if a model decides to ignore the prompt.

### Added

- **`metadata.is_agent` boolean flag on contacts.** New optional field on `ContactMetadata` (in `src/contacts/bio-loader.ts`). Operator sets it on the contact representing the _other_ end of an agent-to-agent channel — e.g. when Zee's address book gains a contact for Coop's WhatsApp account, that contact gets `is_agent = true`. Lives in the existing `contacts.metadata` JSON column; no schema migration. Same write-path discipline as the headline sweep (raw-merge on update so unknown operator-set keys aren't stripped).
- **Inter-agent system block.** `src/contacts/inter-agent-block.ts` exposes `buildInterAgentBlock(peerContact)`, returning a system-prompt block when `metadata.is_agent === true`. The block tells the receiving model two things explicitly: (1) the other end is another autonomous agent, not a human, and (2) silence is the correct outcome of a wound-down conversation between agents. Pure pleasantries with no actionable content → don't reply. Short factual closes that carry state ("Done." / "Confirmed." / "Will do.") are still permitted. Returns null when the peer is undefined or not flagged, so the caller cleanly omits the block.
- **Trigger-runner wiring for the new block.** `src/scheduler/trigger-runner.ts` now loads the conversation's peer contact (via the `conversation.contact_id` field — the inbound side per M27.3, not the principal) and threads the inter-agent block into `buildChatRequest` via a new optional `interAgentBlock?: string` field on `ChatRequestInput`. Block lands between the address-book roster and the helpers / directory-hint capability blocks, so the "you're talking to an agent, silence is fine" rule sits close to the people-context blocks it relates to. Chat-socket Flow A doesn't need this — operator chatting with their own agent is always principal-to-agent, not agent-to-agent.
- **CLI surface.** `sycamore contact create --agent` sets `metadata.is_agent = true` at creation. `sycamore contact set <slug> --agent` flips an existing contact to agent status; `--no-agent` clears the flag (without touching other metadata keys). `sycamore contact show <slug>` now renders a "Kind" line (`agent` or `human`) and a "Headline" line alongside the existing display.

### Changed

- **Deduplicated `readRawContactMetadata` helper.** Same tolerant raw-JSON parser was previously inlined in `headline-sweep.ts` and `contact-note-add/tool.ts`. Adding a third caller (`sycamore contact set`) tipped the balance; now lives once in `bio-loader.ts` and is imported by all three. Identical behaviour, single source of truth — important because the discipline this helper enforces ("never strip operator-set keys we don't yet recognise") is load-bearing across every contact-metadata write path.

### Notes for operators

- Mark another agent's contact as such with `sycamore contact set <slug> --agent`. The next inbound message from that contact will carry the inter-agent block in the agent's system prompt; expect noticeably terser replies and willingness to fall silent on pleasantries.
- This is layer 1 of three. Watch the rate at which Zee↔Coop trade messages — the prompt rule should hold, but if it doesn't, layer 2 (`[gateways.whatsapp.inter_agent] max_auto_replies` / `cooldown_minutes`) is the planned mechanical backstop. Don't put two agents in touch with each other under high token pressure (e.g. on a heavy task day) until the test settles.

## [0.32.0] - 2026-04-27

The agent now has lightweight awareness of every contact in the operator's address book. When the operator asks "send Elliot an email" or refers to anyone other than the principal in conversation, the agent already knows who they are without having to search — every Flow A request carries an "address book roster" system block listing each contact as a one-line auto-summary (`Elliot Cooke — Paul's business partner at Headwall`). Two regen mechanisms keep the roster fresh: the dream cycle sweeps mtime-newer bios once a day, and any agent tool that mutates a bio NULLs the cached headline so the next chat request regenerates it just-in-time. Three new contact tools land alongside, with a strict no-identifier-values-in-LLM-context posture so phone numbers and email addresses never enter the model's prompt — the agent works in slugs, downstream send tools resolve identifier values server-side. Driving use case: an operator chatting to their agent via WhatsApp can now say "tell me about Elliot" and get a useful answer the same minute they finish setting up the contact, instead of having to wait for the next overnight dream tick.

### Added

- **Address-book roster system block.** `src/contacts/roster.ts` builds a per-request "People in your address book" block listing every contact (excluding the current principal — their bio is already in context via the existing principal-bio block). Each contact appears as `- <headline>` where the headline is a one-line LLM-generated summary stored in `contacts.metadata.headline`. Wired into both the chat-socket Flow A path (`src/socket/server.ts`) and the trigger-runner Flow A path (`src/scheduler/trigger-runner.ts`), so WhatsApp inbound and cron-driven dispatches see the same roster the CLI socket does. Returns null when empty (no eligible contacts) so caller cleanly omits the block. Threaded through `buildChatRequest` as `addressBookRoster?: string` — same shape as the existing `contactBio` field.
- **`metadata.headline` + `metadata.headline_generated_at` schema additions.** `ContactMetadata` (in `src/contacts/bio-loader.ts`) gains two optional fields: `headline` is the rendered one-liner, `headline_generated_at` is the ISO timestamp of the bio file's mtime at generation time (not "now" — storing the source mtime means a sweep that runs without the bio changing skips the contact). No DB migration needed; both keys land in the existing `contacts.metadata` JSON column. `parseContactMetadata` surfaces them on the read side; the write paths (headline-sweep, `contact_note_add`) merge against the _raw_ JSON instead of the typed parser so they never strip operator-set keys the type doesn't yet recognise.
- **Headline generator.** `src/contacts/headline-generator.ts` exposes `generateContactHeadline({ aliases, modelAlias }, { displayName, bio }) -> string` — calls the configured fast model with a tight system prompt that instructs the model to produce `<Name> — <short relationship/role>` in ≤80 characters. Strips quotes the model occasionally adds despite the prompt, collapses internal newlines, and word-boundary-truncates to a hard 120-char cap. Throws on empty / failed responses so callers (the dream's per-contact loop, the JIT-regen path) can decide whether to log-and-skip or surface to the operator. 9 dedicated tests.
- **Headline sweep — dream-cycle integration.** New `regenerateStaleHeadlines` in `src/contacts/headline-sweep.ts`. Walks every contact, stats each bio file, and regenerates the headline whenever the mtime is newer than `metadata.headline_generated_at` (or whenever the headline is missing entirely — which catches both first-run and post-mutation NULL'd cases). Per-contact failures log and continue: one rate-limited LLM call won't tank the rest of the sweep. The dream executor (`src/memory/dream-executor.ts`) now calls the sweep after its bio-update step and surfaces the regenerated slugs in its result type (`headlinesRegenerated: string[]`), the `dream_result` socket message, and the CLI / WhatsApp formatter output. 7 dedicated tests.
- **Just-in-time headline regen on roster build.** When the roster builder finds a contact with a bio file but no cached headline (i.e. the agent's `contact_note_add` tool just NULL'd it during this conversation), it triggers a synchronous regen sweep before rendering. Operator UX: "I just told the agent something about Elliot, the next message I send shows the updated headline in the agent's awareness." The first request after the mutation pays one fast-model call's worth of latency; subsequent requests ride the cache. Failure-tolerant: a regen exception leaves the previous headline (or absence) in place and rendering continues. 6 dedicated tests in `tests/roster.test.ts`.
- **`contact_search` tool (read-only).** Returns matches for an optional `query` string against display name and slug (case-insensitive substring). Each entry: `slug`, `display_name`, `headline` (or null), `identifier_kinds[]` (e.g. `["email", "whatsapp"]` — values deliberately omitted), `has_bio`. Empty `query` enumerates everyone. Single-query identifier kinds lookup avoids N+1 even for large address books. 7 dedicated tests including the privacy contract assertion.
- **`contact_show` tool (read-only).** Full record for one contact by slug (or UUID): `display_name`, `headline`, identifier _kinds_ (no values), `bio` (markdown content), `dob`, `principal_linked` boolean, `has_bio`. The bio markdown does land in the LLM's tool-result content — that's the same content the bio block injects elsewhere, just explicitly fetchable for any contact at any time. Returns a structured `not_found` error rather than throwing on unknown slug. 8 dedicated tests including a privacy contract assertion that no identifier value ever appears in the JSON-serialised output.
- **`contact_note_add` tool (append-only mutation).** Lets the agent record a single dated observation about a contact in their bio file without giving it the ability to rewrite operator-authored content. Findings: append-only is the right ceiling for the bio-as-injected-context steering risk that CLAUDE.md §"Security and trust rules" #3 cares about. The tool finds-or-creates a `## Agent observations` section in `<slug>.md` and appends `- YYYY-MM-DD: <note>` to it; everything else in the file is preserved verbatim. After writing, the tool NULLs `metadata.headline` (preserving every other metadata key including `dob` via the same raw-merge discipline as the headline sweep), so the next chat request's roster build JIT-regenerates the one-liner. Bio file is created and `bio_path` is set on the contact row when the operator created the contact via CLI but hadn't yet written a bio. Atomic write via temp+rename so a crash mid-update can't leave a partial file. Validation rejects empty / multi-line / over-500-char notes. Carries its own `safety.md` with explicit use-it-for / don't-use-it-for guidance for the agent: trust claims, wholesale rewrites, and sensitive identifiers are all explicitly off-limits. 15 dedicated tests including the operator-content-preservation assertion.
- **`contact_note_add`'s `appendAgentObservation` helper as a public export.** Unit-tested directly because the section-finding / blank-line-deduplication logic has enough edge cases (empty file, section absent, section present, section with following sections, iterative appends across many calls) to deserve isolated coverage on top of the end-to-end tool tests.

### Changed

- **`templates/sycamore-sample.toml` enumerates the new tools and adds a documented tool inventory.** `[tools] enabled` example now includes the three new contact tools, and a freshly-added comment block lists every tool that ships in the registry, what it does, and whether it requires a backend section. Operators upgrading from v0.31.x add `"contact_search"`, `"contact_show"`, `"contact_note_add"` to their `[tools] enabled` array to surface the new capabilities to the agent.
- **`DreamResult` carries `headlinesRegenerated: string[]`.** Always present (empty array when the sweep was a no-op). Surfaces up through `sycamore memory dream`'s CLI output, the `dream_result` socket message, and the `/dream` slash command's plain / CLI formatters. Operators get a one-line summary of which contacts had their headlines refreshed in any given dream cycle.
- **Drive-by: `## Dream updates (date)` heading in bio files now renders correctly.** Previously the dream-executor used a double-quoted string with literal `${...}` characters inside, leaving operators with bio sections headed `## Dream updates (${new Date().toISOString().slice(0, 10)})`. The v0.31.1 sprint already fixed it; v0.32.0 just confirms the fix has soaked.

### Notes for operators upgrading from v0.31.x

- Add `contact_search`, `contact_show`, and (optionally) `contact_note_add` to `[tools] enabled` in `~/.sycamore/sycamore.toml` to surface the new tools.
- The first `sycamore memory dream` after upgrade will populate `metadata.headline` for every contact with a bio. Expect a few seconds of LLM call time per contact during that first sweep.
- Read `src/tools/contact-note-add/safety.md` (or the operator override at `~/.sycamore/safety/tools/contact_note_add.md`) before enabling the write tool. Append-only is the design ceiling, but the agent's notes still land in auto-injected context, so the safety doctrine matters.

## [0.31.1] - 2026-04-27

Hardening release. `sycamore memory dream` and the chat-side `/dream` slash command can now run side-by-side without racing on `core.md` or contact-bio writes — concurrent dreamers serialise via a lockfile mutex, and each rewrite is atomic via temp+rename so a partial write can never be observed mid-update. A packaged systemd timer ships out of the box for operators who want consolidation to run on a schedule rather than relying on the chat surface, and the v0.31.0 deployment-loop fixes (provider init, runtime markdown shipping, ReadWritePaths relaxation, `shell_exec` always-on) ride along.

### Added

- **Atomic file replacement for dream writes.** `core.md` and contact bio files are now updated via a "write-to-temp + `rename(2)`" pattern (`src/lib/atomic-write.ts`). `rename(2)` is atomic on POSIX, so any reader of `core.md` either sees the previous content or the new content — never a partial blend. The previous `writeFileSync` path issued one or more raw `write(2)` calls, leaving a window where a concurrent reader (the daemon's request-builder, mid-turn) could see the first half of the new content followed by the tail of the old. New helper supports an explicit `mode` option and inherits the existing target's mode bits when replacing, so atomic-replacing a `0600` file stays `0600`. Includes the `writeSync` short-write loop that `writeFileSync` only handles via callback variants. 9 dedicated tests cover fresh writes, replacements, mode preservation, no temp leftovers, failure-preserves-original, 64KB content, and Buffer input.
- **Dream lockfile mutex.** `runDream(...)` now acquires `${dataDir}/dream.lock` via `O_EXCL` (Node's `wx` open flag) before doing any work; if a stale or in-progress lockfile exists, it bails out with `lockHeld: true` rather than racing a parallel dreamer. Two parallel dreamers — say a systemd timer firing while an operator runs `sycamore memory dream` by hand — would otherwise race on `core.md` and bio writes _and_ double-consume short-term files (both unlinking the same paths, possibly losing data). The lockfile turns the second caller into a clean refusal. Stale lockfiles (e.g. a crashed dream that didn't reach its finally block) require operator intervention — `rm ~/.sycamore/data/dream.lock`. Auto-recovery via PID-checks was deliberately not implemented because the cure (silently stomping on a real running dream) is worse than the disease (an obvious operator-visible error). `DreamResult` gains an optional `lockHeld` field; the chat-side `DreamResult` payload carries it through as `lock_held` so the WhatsApp / CLI surfaces can render a useful refusal message. Threaded through `ChatSocketDeps`, `DispatchContext`, and `SlashCommandDeps` so every Flow A surface (CLI socket, WhatsApp slash, periodic CLI invocation) shares one mutex. 4 dedicated tests cover acquire/release on no-op, refuse-when-held, no-lockfile-when-path-absent, and a direct `O_EXCL` race probe.
- **`sycamore-dream.service` + `sycamore-dream.timer`.** Optional systemd-user units that ship in the npm tarball alongside the existing `sycamore.service`. The `.service` is `Type=oneshot` and runs `%h/.local/bin/sycamore memory dream`; the `.timer` fires daily at 03:00 local time with a `Persistent=true` catch-up if the host was off, and a `RandomizedDelaySec=300` jitter to spread load if many agents share an upstream LLM rate-limit window. Provisioned by `sycamore init` (skip-if-exists, like the daemon unit), but **not** enabled by default — operators run `systemctl --user enable --now sycamore-dream.timer` when they're ready. `init`'s "Next steps" block now lists the timer as step 7 (between linger setup and WhatsApp pairing). `npm-pack-shape` test asserts both unit files ship.

### Fixed

- **`sycamore memory dream` now registers providers before invoking the dream.** The provider registry is module-level state populated by `initProviders()`; the daemon calls it at startup, but `memory dream` (a separate CLI process with its own state) didn't. Result: dream silently no-op'd with "provider not found" because `getProvider("openrouter")` returned undefined in the empty registry. The fix mirrors what `sycamore model list` already does — call `initProviders(toml.providers)` before doing the work. Confirmed end-to-end against the dev DB; 7 short-term files dreamed into long-term in 9 seconds.
- **Runtime markdown assets now ship with the compiled tarball.** `tsc` compiles `.ts` → `.js` but doesn't copy non-TS files; until now, the 7 tool `safety.md` blocks and 5 memory-strategy prompts (consolidation, compression x3, dream) lived as siblings of TS source but weren't in `dist/`. Production `npm install -g` hit `ENOENT` the first time any of them was read at runtime — Zee's deployment surfaced this when the consolidation threshold first tripped. New `scripts/copy-build-assets.mjs` walks `src/` for `.md` files after `tsc` and copies each to the matching path under `dist/`. Wired into `npm run build` so the regular build flow always produces a complete tarball. `npm-pack-shape` test asserts every required asset appears in the tarball — the gate that catches this silently breaking again.
- **Bio dream-update heading rendered the literal string `${...}`.** A pre-existing bug: the bio-write block in `dream-executor.ts` used a double-quoted string with `${new Date().toISOString().slice(0, 10)}` inside, which was never evaluated — operators with active dreams accumulated bio sections headed `## Dream updates (${new Date().toISOString().slice(0, 10)})`. Now a proper template literal renders today's ISO date as intended. Existing bad headings stay in the file until the operator edits them out.

### Changed

- **systemd unit relaxed to `ReadWritePaths=%h /var/sycamore`** (down from a per-directory enumeration of `~/.sycamore`, `~/Projects`, `~/Documents`, etc.). `ProtectHome=read-only` is also dropped. The narrow list contradicted Sycamore's "OS is the security boundary" doctrine by adding a bespoke systemd allowlist on top of unix file perms, and it produced operator friction every time the agent picked up a new use case (Zee hit it on `~/Pictures`; future operators would hit it on Maildir, `~/src`, app config dirs, …). The agent runs as the agent user; with `shell_exec` opt-in but unrestricted by design, narrowing _inside_ that user's home was theatre. `ProtectSystem=strict` stays — `/etc`, `/usr`, and the rest of `/var` outside `/var/sycamore` remain read-only. `NoNewPrivileges=true` and `PrivateTmp=true` stay. Operators wanting tighter sandboxing can drop in a `~/.config/systemd/user/sycamore.service.d/override.conf` with a narrower allowlist — same mechanism, opposite default. **Operators upgrading from v0.31.0**: the dropped unit at `~/.config/systemd/user/sycamore.service` is provision-skip-if-exists, so an upgrade won't overwrite it — `rm ~/.config/systemd/user/sycamore.service` + re-run `sycamore init` to pick up the simpler unit, or copy the new `[Service]` block manually.
- **`shell_exec` is no longer dev-only.** The tool definition carried `dev_only: true` from its early days (when the safety surface was still being built) — that meant operators who explicitly added `shell_exec` to `[tools] enabled` in production saw silent disagreement: TOML enabled, runtime disabled. Now that the helpers infrastructure, secrets injection, and per-tool `safety.md` are all in place, the registry's explicit-enable opt-in IS the consent gate. CLAUDE.md §"Security and trust rules" already documented this stance ("`shell_exec` runs via `bash -c` with no in-app allowlist. The full shell is available; OS-level controls are the only real restriction") — the code just hadn't caught up.

## [0.31.0] - 2026-04-26

First real-world end-to-end deployment landed. Zee — an existing OpenClaw agent — migrated onto Sycamore on a separate Raspberry Pi via `npm install -g <tarball>` → `sycamore init` → `import-from-openclaw.sh` → `db migrate` → contact + WhatsApp linking. Six of nine deployment chunks done (1+4 packaging, 2 `.env` retirement, 3 chat-socket relocation, 5 `sycamore init`, 6 systemd unit). Fresh-Pi exercise also surfaced four real bugs that are fixed in this release.

### Added

- **WhatsApp identifier canonicalisation in `sycamore contact add-id`.** `--kind whatsapp --value 447712345670` (or any phone-shaped variant) now stores `447712345670@s.whatsapp.net` — the JID format the gateway's inbound resolver actually uses. Without this, operators set up their contact with the bare phone, sent themselves a test message, and got `whatsapp inbound dropped: unresolved peer`. Already-canonical JIDs pass through unchanged.
- **`sycamore init` now creates the daemon's ENSURE_EXIST subdirectories** (data/, handlers/, memory/, address-book/, ~/helpers). Previously init only created `~/.sycamore/` itself; the daemon's startup loop fixed the rest, but operators running `sycamore db migrate` (or `sycamore secret set`) before ever booting the daemon hit "Cannot open database because the directory does not exist". Init now mirrors the daemon's loop using default paths. `resolveDirectories` accepts an optional `homeOverride` so init's tests can target temp dirs.
- **`sycamore db migrate` CLI command + production-safe migrations directory resolution.** The planning doc and `sycamore init`'s "Next steps" both told operators to run `sycamore db migrate` after installing, but the command was never built and the underlying knex configs hardcoded `./src/db/migrations` (cwd-relative — broken on a globally-installed package). New `src/db/migrations-config.ts` resolves the directory + extension via `import.meta.url`, so dev (`src/db/migrations/*.ts` via tsx) and prod (`dist/db/migrations/*.js` via node) both work. `src/db/index.ts`, `src/cli/db.ts`, and `knexfile.ts` all use the helper. New `database migrate` subcommand applies pending migrations; `--status` flag lists what's pending without applying. Daemon auto-migrate behaviour unchanged (dev-only, deliberate).
- **systemd user unit + init drop**. Ships `systemd/sycamore.service` in the npm tarball: `Type=simple`, `ExecStart=%h/.local/bin/sycamore-daemon`, `Restart=on-failure` with 5s back-off, `Environment=NODE_ENV=production`, plus the standard hardening (`PrivateTmp=true`, `ProtectSystem=strict`, `ProtectHome=read-only`, `NoNewPrivileges=true`) and `ReadWritePaths=%h/.sycamore /var/sycamore %h/Projects %h/Documents` so the daemon can write its socket, state, and task workspaces without sudo. `sycamore init` now drops the unit into `~/.config/systemd/user/sycamore.service` (skip-if-exists, never overwrites operator customisations). After `sycamore init` the operator runs `systemctl --user enable --now sycamore` and they're up. `npm-pack-shape` test confirms the unit ships.
- **Init platform check.** `sycamore init` now refuses early on macOS / Windows / non-systemd Linux, pointing the operator at the planning-doc guidance (Linux VM or WSL2 for non-Linux; "v1.0 doesn't ship an OpenRC story" for non-systemd Linux). Detected via `process.platform === "linux"` plus `existsSync("/run/systemd/system")`. Tests pass `skipPlatformCheck: true` so the suite stays portable.
- **`sycamore init` subcommand**. Idempotent first-run setup: refuses to proceed unless Node ≥ 22, `$HOME` is writable, `~/.sycamore/` is either absent or already at `0700` and owned by the running user, and `/var/sycamore/` is in place with `sycamore` group membership. On success: creates `~/.sycamore/` at mode `0700`, runs `provision()` to drop SOUL.md, SAFETY.md, sycamore.toml, memory templates, and the stock avatar, chmods the TOML to `0600`, and prints a "Next steps" block walking the operator through `db migrate` → `principal create` → `contact add` → `systemctl --user enable` → `loginctl enable-linger`. `bin/sycamore` dispatches `init` to a slim `init-entry.ts` that doesn't import `src/config/index.ts`, mirroring the chat-entry pattern (config can't load until init has produced its inputs). Re-runs are no-ops; a wrong-mode `sycamore.toml` gets chmod'd back to `0600` automatically.
- **`provision()` chmods `sycamore.toml` to `0600` on first creation.** The shipped template is `0664` in the repo and `copyFileSync` preserves source mode, so without this the second daemon boot after a fresh provision would FATAL on the new TOML perm gate. Also dropped `provision()`'s dependency on `src/lib/log.ts` (which transitively pulls config) — the function is now usable from any entry point, including init's pre-config dispatch.
- **Platform-formatting system block (gateway-specific).** When a chat dispatch is bound to a non-CLI gateway, the request builder now appends a per-platform hint describing the markdown subset the receiving client actually renders. WhatsApp gets one out of the box: don't use `#` headers (render as literal text), don't use markdown tables (pipe characters render as text), prefer `*bold*`/`_italic_`/`` `monospace` `` for emphasis, paste URLs plain (no auto-linking), keep messages short. CLI / HTTP get nothing — full markdown is assumed. Idea borrowed from OpenClaw's general AGENTS.md doctrine, narrowed to the surfaces that actually need it. New `src/lib/platform-formatting.ts`; the trigger-runner sets `surface: "whatsapp"` from `conversation.gateway_kind`. Easy to extend when Discord / Slack land.
- **`SOUL.md` template now carries a "Memory between sessions" doctrine** ("Mental notes don't survive. Files do."). Not a behaviour change in the daemon — a default reminder for new agents that arrives via `provision()`. Borrowed from OpenClaw's "write it down" rule.
- **Directory-hint system block.** Every Flow A (chat), Flow B (task iteration), and Flow C (handler) request now carries a single system block describing the conventional locations on the host: `~/Projects/` for multi-file work, `~/Documents/` for standalone documents, `~/Pictures/`, `~/Downloads/`, `~/Music/`, `~/Videos/`. Framed as defaults the operator's instructions can override, not as rules. A second section points at `~/.sycamore/` as the agent's own state — readable for self-diagnosis ("why isn't OpenAI configured?"), with an explicit reminder to redact API keys when echoing fragments of `sycamore.toml` in chat. Paths are absolute (resolved through `resolveDirectories` and `[tasks].workspace_root`), so operator overrides flow through naturally. Cached as `ephemeral` alongside the helpers blocks. See `src/lib/directory-hints.ts`.

### Changed

- **`file_read` uses `file --mime-type` for binary detection.** Replaces the previous null-byte heuristic with an actual `libmagic` lookup, so the BINARY_FILE error names the detected format ("application/vnd.sqlite3", "application/pdf", "image/png") rather than just "appears to be binary." The agent now has enough information to route to a format-specific tool via `shell_exec` (e.g. `pdftotext` for PDFs) instead of giving up. Allowlists `text/*`, an explicit set of human-readable `application/*` mimes (json, javascript, x-shellscript, x-yaml, toml, …), the RFC 6839 `+xml` / `+json` / `+yaml` suffix family, and `inode/x-empty` (zero-byte files). When `file(1)` isn't installed (e.g. minimal Alpine), graceful fallback to the null-byte sample keeps the tool working at the cost of less informative errors. Operators on Debian-derived distros and macOS have the binary by default.

### Removed

- **Vestigial `directories.workspaces` removed.** The `~/.sycamore/workspaces` dotdir was a leftover from before the visible-workspace pivot — it was created at startup, surfaced in the banner, and configurable via `[directories] workspaces`, but no consumer ever read the field. Tasks use `[tasks] workspace_root` (default `~/Projects/`) for their workspace root instead. Operators with the empty `~/.sycamore/workspaces/` dir can now `rmdir` it.
- **`.env` and `dotenv` retired**). `src/config/env.ts`, `.env.example`, and the `dotenv` dependency are gone. The operator-facing config surface is now `~/.sycamore/sycamore.toml` exclusively. `process.env` is reserved for OS / Node conventions only — `NODE_ENV`, `LANG`, `HOME`, `USER`, `XDG_*`, `PATH`. The CLAUDE.md "no `process.env` outside `src/config/*`" rule has been retightened to reflect the new contract; `templates/sycamore-sample.toml` documents every section the operator can configure (HTTP, database, log, providers, secrets, chat, web_search, …). `knexfile.ts` reads from TOML directly via the same loader the daemon uses.

### Changed

- **0600 gate moves from `.env` to `sycamore.toml`**). The daemon now refuses to start if `~/.sycamore/sycamore.toml` exists with permissions looser than `0600` (or the read-only equivalent `0400`). The error message points operators directly at the `chmod` command.
- **`sycamore chat [agent_user]` is now config-free**). `bin/sycamore` dispatches `chat` invocations to a new slim `src/cli/chat-entry.ts` that registers only the chat subcommand. The chat client doesn't statically import `src/config/index.ts` (or anything that does), so cross-user invocations from operator accounts (`pfaulkner` running `sycamore chat coop`) skip the daemon's config pipeline entirely — no `0600` gate, no DB ownership check, no provider-key parsing. Locale falls back to `LANG` when no operator-side TOML exists. Every other subcommand still goes through the full CLI.
- **TOML is now the primary config surface**). `~/.sycamore/sycamore.toml` gains new sections — `[http]`, `[database]`, `[log]`, `[providers.<name>] api_key`, `[secrets] passphrase`, `[tools.web_search.brave] api_key` — that replace the corresponding env vars. Env vars stay honoured as legacy fallbacks during the transition, so operators can migrate keys at their own pace; sub-commit (c) deletes `dotenv`, `.env`, and `.env.example` once the migration is done. Stray `process.env.*` reads in `src/cli/db.ts`, `src/cli/commands/database.ts`, and `src/cli/commands/apikey.ts` now flow through the shared `config` object too. Tests are hermetic: TOML loading is skipped under `NODE_ENV=test` so they never touch the operator's live config.
- **`npm run dev` now bakes `NODE_ENV=development` into the script** so the dev path doesn't depend on `.env` for that one variable. `LOG_LEVEL` is intentionally not baked — its parser already defaults to `info`, and a hardcoded value would block shell-prefix overrides like `LOG_LEVEL=debug npm run dev`.
- **Chat socket relocated to `/var/sycamore/<agent_user>.sock` in production**. Resolution order is now `[chat].socket_path` (TOML override) → `/var/sycamore/<user>.sock` (production) → `${projectRoot}/var/<user>.sock` (development). The `CHAT_SOCKET_PATH`, `CHAT_SOCKET_GROUP`, and `RUNTIME_DIRECTORY` env vars are gone. Group ownership is inherited from the parent directory's setgid bit (operators set `/var/sycamore/` to `2775 root:sycamore` once at install time), so the daemon no longer chowns sockets after bind. A new production-only preflight check verifies that `/var/sycamore/` exists, is writable, and that the daemon's user is a member of the `sycamore` group — failure prints the install snippet and refuses to start.
- **`sycamore chat [agent_user]` accepts a positional argument** for cross-user chat (e.g. `sycamore chat coop` from the operator account). The CLI bypasses TOML loading when targeting another user's socket — operators don't need `~/.sycamore/` on their own account. `EACCES` on connect now nudges the user to `usermod -aG sycamore`.
- **Package renamed to `@headwalluk/sycamore`** — npm scope claimed; brand identity (HTTP root response, log banners, the `sycamore` command name) remains unscoped via a `stripNpmScope` helper in `src/constants.ts`. The `pkg.name → PROJECT.NAME` chain now strips a leading `@<scope>/` so user-facing surfaces stay clean while npm's distribution coordinate carries the scope.
- **Two `bin` entries.** `sycamore` (CLI) is unchanged; `sycamore-daemon` is the new long-running entry point. The daemon binary mirrors the CLI's dual-mode dispatch (compiled `dist/app.js` if built, `tsx src/app.ts` fallback) so it works identically from a git checkout and from a global npm install. systemd unit's `ExecStart=` will point at `sycamore-daemon` directly — no subcommand to forget.
- **`publishConfig: { "access": "public" }`** added so scoped publishing doesn't accidentally land as a private package.
- **`prepublishOnly` script runs `npm run build`** automatically before pack/publish, so the dist always matches the source.

### Added

- **WhatsApp inbound media routing (M16.D1.2).** Inbound `imageMessage` payloads with an Anthropic-vision-supported mime type (`image/jpeg|png|webp|gif`) are now downloaded via baileys' `downloadMediaMessage`, persisted to the on-disk media store (M16.D1.1), and announced as a `whatsapp.media.arrived` event on `trigger_queue`. Other media kinds (`videoMessage`, `audioMessage`, `documentMessage`, `stickerMessage`, `ptvMessage`) and images with unsupported mime types route through an "unsupported" variant of the same event so the agent can apologise rather than silently failing — no download attempted on that path. The trigger payload is metadata-only (mime, paths, caption, peer JID) — bytes never auto-inject into LLM context, preserving the prompt-injection defense. New `connector.setMediaInboundHandler` on the WhatsApp client; new `handleInboundMedia` in `src/gateways/whatsapp/media-handler.ts` mirrors the text router's peer-resolution + LID-resolution + new-vs-existing-conversation logic. Drop reasons: `from_me`, `invalid_jid`, `unresolved_peer`, `download_failed`. Bytes are NOT downloaded for unknown peers (saves the disk write) or for unsupported media kinds. 16 parser tests + 13 handler tests.

## [0.30.3] - 2026-04-25

Real-world-testing release. Operator spent the afternoon building Sycamore's first end-to-end Coop-driven task — a docs→WordPress sync for sycamore-ai.net — and four small gaps surfaced in the process. Each fix is narrow and load-bearing for the broader test, and together they harden the helpers-as-customisation-points story M31.1 set up: helper invocations are now portable across operator setups, contact-bio context reaches every Flow A surface (not just the chat socket), the CLI works from anywhere on the host, and the dream cycle stops writing facts that go stale.

### Added

- **`shell_exec` `helper` field** — optional slug naming a helper directory; when set, the tool resolves `<helpersRoot>/<slug>/`, validates the slug shape (same `^[a-z0-9][a-z0-9_-]*$` regex used for secret names — anti-traversal), confirms the directory exists, and runs the command with `cwd` set to it. Lets helper README authors invoke bundled scripts as `bash my-script.sh` without hardcoding absolute paths or making assumptions about where `[directories].helpers` is configured. Composes with the existing `secrets` env-var injection on the same call. Backwards compatible — `helper` field absent means existing `shell_exec` behaviour. Authoring-guide system block teaches the agent the convention. Three new error surfaces: `helpers_not_configured`, `invalid_helper_slug`, `helper_not_found`. Coop's first real-world helper (`sync-sycamore-docs`) updated to use the new shape — `bash sync-docs.sh` instead of `bash /home/coop/helpers/sync-sycamore-docs/sync-docs.sh`.

### Fixed

- **`bin/sycamore` invoked from outside the project tree now finds `.env`.** Previously `cd ~ && /usr/local/src/sycamore/bin/sycamore secret list` failed with "secrets not configured" because the env loader looked for `.env` under `process.cwd()`, not the project root. Fix: resolve `.env` relative to the env-loader module's own location (`src/config/env.ts` in dev, `dist/config/env.js` in prod — both two directories below the project root, both reachable via `fileURLToPath(import.meta.url)`). Same `fileURLToPath` pattern already used in `app.ts:277` and `constants.ts:87`. The `SYCAMORE_ENV_FILE` env var override is preserved as the explicit escape hatch for unusual deployments (operators with `.env` outside the project tree, future npm-installed Sycamore where the project root is a `node_modules` subdir, etc.). Daemon path unchanged: `npm run dev` still works because `cwd` and the project root happen to coincide there.
- **WhatsApp / event-driven dispatches now inject the principal's contact bio + a localised system prompt.** Direct follow-up to v0.30.2: when the operator asked Coop "what's my age?" via the CLI chat socket the answer was correct (50 years old) because the chat socket loads the bio block; via WhatsApp the same question came back with "I don't know" because the trigger-runner skipped bio loading entirely. Same gap also dropped the M22a locale hint from WhatsApp inbound dispatches, leaving DOB-derived dates in whatever locale the runtime defaulted to. Fix: `TriggerRunnerDeps` gains `addressBookDir?` and `defaultLocale?`; `app.ts` populates both from `directories.addressBook` and the resolved default locale; `trigger-runner.ts` resolves dispatch locale (conversation-row → default) and calls `buildContactBioBlock` for the principal contact, threading `contactBio` and `locale` into `buildChatRequest`. Brings WhatsApp and other event-driven Flow A surfaces in line with the chat socket.

### Changed

- **Dream + consolidation prompts now exclude ages from bio updates.** Direct follow-up to v0.30.2's DOB injection: the dream cycle had been writing "X is N years old" lines into bio markdown, which goes stale every birthday — exactly the staleness v0.30.2 was meant to fix. Both `consolidation-prompt.md` (which flags items as bio-worthy) and `dream-prompt.md` (which writes the actual updates) gained explicit rules: a person's _age_ is not bio-worthy; their _date of birth_ is. When source material referenced an age rather than a DOB, the prompt instructs translation to an approximate DOB using the dream-time `current_datetime` variable, with the approximation made visible in the captured fact. No code change — pure prompt-engineering tweak. Existing bio markdown with hard-coded ages is unaffected; operators can edit those out manually if they bother them.

## [0.30.2] - 2026-04-25

Polish addition for M21 (Address book): contacts now carry an optional date-of-birth field, and the agent's system context includes a freshly-computed "currently N years old" line whenever a contact has DOB set. Direct fix for the staleness problem where bio prose like "Paul is 49 years old" hard-codes a fact that drifts every birthday — the operator stops worrying about hand-editing ages, the agent always gets the current number.

Bonus: Flow B (task iteration) and Flow C (handler) now inject the principal's contact bio block alongside Flow A (chat). Previously bio was a chat-only context block; now a task drafting an email under the operator's name benefits from the same operator-context block.

### Added

- **`contacts.metadata.dob`** as the canonical place to store an ISO 8601 (`YYYY-MM-DD`) date of birth. No schema migration needed — the original `contacts.metadata` JSON column was designed for exactly this case (the migration's comment from M21 reads "JSON: tags, birthday, etc.").
- **`computeAge` / `parseDob`** in `src/contacts/age.ts`. Calendar-correct (decrements when the birthday hasn't happened yet this year), tolerates leap-day birthdays sensibly, rejects malformed and future-dated input. 14 dedicated tests.
- **`buildContactBioBlock`** in `src/contacts/bio-loader.ts`. Composes the operator-authored bio markdown with an auto-generated "Currently N years old (born <localised date>)." line when DOB is set. Locale-aware date formatting via `Intl.DateTimeFormat` so en-GB sees "14 February 1978" while en-US sees "February 14, 1978". Graceful degradation when DOB is malformed (bio markdown stands alone). 15 dedicated tests covering every shape combination.
- **`sycamore contact set <id-or-slug> --dob <YYYY-MM-DD>`** new admin CLI subcommand. Accepts `--dob ""` to clear. Validates the input and prints the resulting age in the success message ("Set DOB on contact "Paul Faulkner" to 1978-02-14 (currently 50 years old).").
- **Bio preview in `sycamore contact show`** — new "Bio (as the agent will see it):" section renders exactly what the agent gets injected, so operators can sanity-check before chatting.

### Changed

- **Flow B and Flow C request builders now accept a `contactBio?` field.** Flow B's iteration executor populates it from `findContactByPrincipal(task.principal_id)` + `buildContactBioBlock`; Flow C's input shape is wired but its caller is M14.4-deferred (handler executor not yet built). Flow A's chat socket now uses `buildContactBioBlock` rather than the bare `loadContactBio`, so the auto-age line reaches there too.
- **`TaskRunnerDeps` and `RunIterationDeps` gain an `addressBookDir?` field.** `app.ts` populates it from `directories.addressBook` so the iteration executor can load contact bios on every Flow B dispatch.

## [0.30.1] - 2026-04-25

Patch release for M31.2 — the mtime-based scan cache for the helpers layer. The empirical gate the planning doc set ("if cold-scan time on Pi-class hardware exceeds 50ms, add the cache") was satisfied with margin: a real Product Manager Skills clone of 105 helpers on a Pi 4 measured 296ms cold and 222ms warm-restart, leaving ~222ms parse-bound work on every per-request scan. Adding the cache makes the second LLM turn onward effectively free for the helpers layer.

Same release adds two small operator-facing improvements that landed alongside M31.1's first day of real-world use: a Helpers section in the startup banner showing loaded/skipped counts plus scan duration, and a one-time end-of-startup-scan log line naming any frontmatter keys that aren't in our schema (so operators see "your skills repo uses these extra fields" once per boot rather than once per turn per helper).

### Added

- **M31.2 mtime-keyed scan cache for helpers.** New `src/helpers/cache.ts` with `HelperScanCache` (module-singleton, daemon-lifetime). The scanner now `stat`s each metadata file before reading, consults the cache by `(path, mtimeMs)`, and on a hit returns the previous Helper object verbatim — no `readFile`, no YAML parse. On a miss, parses normally and stores. After every scan, `evictExcept(currentMetadataPaths)` drops entries for helpers that disappeared from the corpus (deleted, renamed, switched README↔SKILL). Same shape as the v0.29.3 `loadedMtimeMs` pattern in the secrets backend. Tests cover hit / mtime-invalidation / new-helper / eviction / README↔SKILL switch / unknownFields preservation.
- **Helpers section in the startup banner.** Always shown (matches the Secrets section pattern). Reports loaded count + skipped count when nonzero + scan duration + helpers root path. The duration field is direct evidence for future operator decisions about corpus size at scale.
- **Scan-time aggregation for unrecognised frontmatter keys.** Parser identifies keys outside our schema per-helper; scanner builds a sorted union across the corpus; `app.ts` emits exactly one info-level log line at startup naming the union ("detected additional helper meta fields: [intent, type, theme, …]"). Per-request scans don't surface this — operators see the signal once per boot, not once per turn per helper.

### Changed

- **`scanHelpers` returns `ScanResult` (was `Helper[]`).** Three new fields beyond the array: `skipped` (per-directory failure trace), `unknownFields` (sorted union of unrecognised frontmatter keys), `durationMs` (scan wall-clock time). Per-request callers (`appendHelperBlocks`) destructure `.helpers` and ignore the rest. The startup scan in `app.ts` uses all four. No behavioural change for callers that only consumed the helpers list.

## [0.30.0] - 2026-04-24

**M31.1 helpers infrastructure — end-to-end.** Operator-authored capabilities under `~/helpers/<slug>/` now surface in the agent's system prompt automatically. A helper is a directory containing a README.md (or SKILL.md as a fallback, so Claude Code skill repos clone in without renaming) with YAML frontmatter — only `description` is required — plus optionally one or more executables the agent invokes via `shell_exec`. Live-validated against Coop in chat the evening of the release: operator dropped a `hello` helper into `~/helpers/`, the agent discovered it from the new "Available helpers" system block, read the README via `file_read` when the first invocation needed an argument, retried, and printed "Hello Paul." Operator-facing reference stub at [`docs/helpers.md`](docs/helpers.md).

Alongside M31.1, this release bundles planning and operator-facing documentation for two other tracks that have been maturing in parallel: M17 mail integration (four email-configuration walkthroughs stubbed, generic SMTP+IMAP fleshed out end-to-end) and M31 itself.

### Added

- **M31.1 Helpers infrastructure.** New `src/helpers/` module with `scan.ts` / `parse.ts` / `render.ts` / `types.ts` / `index.ts`. YAML frontmatter parsing via `gray-matter` (same library `src/handlers/runbook-loader.ts` already uses). Two system blocks injected into every LLM request via `appendHelperBlocks`: a static authoring guide (always-on, teaches the agent the file-system shape + authoring flow + `chmod +x` rule) and a dynamic "Available helpers" index (one line per helper, omitted when zero helpers exist). Read-fresh on every request — operators drop in / edit / delete helpers and the agent sees the change on the next turn, no restart. Wired into all three flow request-builders (`src/chat/request-builder.ts`, `src/tasks/request-builder.ts`, `src/handlers/request-builder.ts`); `[directories].helpers` (resolved at startup) threaded through the four relevant `Deps` types and into each builder's input object from `src/app.ts`. 44 new tests across four files (parse, scan, render, integration); two existing test files updated for the always-on authoring-guide block now present in every built request. 1586 tests green across 109 files.
- **Operator-facing email documentation — first real content pass.** Four new pages under `docs/`: `email-smtp-imap.md` (reference walkthrough, fully fleshed out against a real operator setup — install, canonical configs for all three tools, expected-output blocks sanitised from real terminal output, chained systemd user timer so one schedule drives mbsync + mu, Expunge upgrade path for two-way sync, linger + journal-inspection guidance), and three provider-specific stubs (`email-gmail.md`, `email-outlook.md`, `email-exchange.md`) with one-liner intent + coverage bullets, to be fleshed out when operators first configure each. "Providers that look standard but aren't" section flags ProtonMail (requires bridge), Tutanota (no IMAP, unsupported), iCloud / Fastmail / Yahoo / cPanel.

### Changed

- **Always-on "Helper authoring guide" system block in every LLM request.** Regardless of whether any helpers are on disk, every chat / task / handler request now carries a small (~15 line) markdown block teaching the agent the helpers file-system shape, frontmatter schema, and authoring flow. Makes "the agent can author a new helper" part of baseline repertoire rather than a capability it has to discover. Operators with zero helpers pay ~40 tokens overhead per turn (measured); each additional helper adds ~8 tokens (slug + description). This is the first static-inject system block in Sycamore — it sets the pattern for future always-on prompt-layer knowledge that isn't memory, isn't safety, and isn't tool-specific.

## [0.29.3] - 2026-04-23

Stability work driven by a morning-of-2026-04-23 WhatsApp incident. Post-v0.29.2 daemon restart surfaced "QR refs attempts ended" — the gateway couldn't complete WhatsApp's pair handshake on startup, caused by a zero-byte `creds.json` left over from a prior failed pair. Fresh re-pair recovered the handshake but exposed two latent issues (link --qr never promoted `_pending/`, and baileys v7's LID-first delivery regressed our address-book lookup). Bumping to baileys 7.0.0-rc.9 along the way was both the forcing function and part of the fix — 6.7.21 hasn't shipped in 5 months, and WhatsApp's LID push isn't reversing. End-to-end validated against a live inbound from a LID-fronted contact: LID resolved, routed to existing conversation, Haiku reply delivered in ~3 seconds.

### Fixed

- **`sycamore whatsapp link --qr` never promoted `_pending/` to its phone-numbered home.** Symptom: operator runs the link command, scans the QR from their phone, CLI prints "Linked successfully. JID: …", then the daemon starts and immediately logs "whatsapp gateway enabled but no paired session." The status listing filters session root for all-digit directory names, so `_pending/` was invisible. A pre-existing code comment ("rename once paired") promised the promotion; the promotion was never implemented. Fix: after a successful QR pair, extract the phone from `info.linkedJid` via `jidToPhone`, close the connector, rename `_pending/` to `<phone>/` before the action handler exits. Also fails loudly when the paired JID doesn't yield a usable phone rather than leaving the session stranded under `_pending/`. Operators no longer need the manual `mv` workaround.
- **Inbound WhatsApp messages from LID-fronted senders were dropped as "unresolved peer."** Baileys 7.x stopped auto-populating `key.senderPn` on LID messages, which our parser had been relying on to swap the opaque `@lid` for the phone JID stored in the address book. Real-world effect: any contact WhatsApp had migrated to LID-first delivery became invisible to Sycamore. Fix: the inbound router now accepts a `lidResolver` hook that delegates to `sock.signalRepository.lidMapping.getPNForLID(lid)`; when `canonicalJid` ends in `@lid` the router resolves to the phone form before the contact lookup. Phone JID flows through the rest of the router so audit logs, conversation keys, and reply routing stay phone-scoped regardless of which identifier WA used on the wire. First-ever message from a never-seen LID still drops (baileys hasn't learned the mapping yet); second message onward resolves cleanly and the mapping persists across daemon restarts.

### Added

- **Richer WhatsApp disconnect diagnostic.** The `whatsapp disconnected — scheduling reconnect` log line now carries `code` (numeric DisconnectReason), `error_message` (underlying Boom message), `is_boom`, and `uptime_seconds` since the last successful `connection="open"`. The uptime field is the critical one — it separates "baileys never finished authenticating" (uptime=null) from "connection was healthy then died after N seconds" (finite uptime). Those are completely different failure modes with the same reason label, and the distinction was invisible before. Same enrichment on the `session revoked` path. Cost: a few extra fields on an already-present warn line; no new I/O.

### Changed

- **Baileys 6.7.21 → 7.0.0-rc.9.** Last stable baileys release was 2025-11-06 (~5 months ago); nothing since. `latest` on npm is the rc. 6.7.x is in slow-motion deprecation against WhatsApp's LID-first direction, so sitting on it until it stops working was a worse option than migrating now while v6 still works as a fallback. Our baileys surface area is small (six long-standing exports from `makeWASocket`, `Browsers`, `DisconnectReason`, `fetchLatestBaileysVersion`, `useMultiFileAuthState`, plus the `WASocket` / `ConnectionState` / `WAPresence` types) — the upgrade was purely mechanical. Tests unchanged shape.
- **`jidToPhone` accepts baileys's multi-device JID shape (`<phone>:<device>@s.whatsapp.net`).** Strips the `:<device>` suffix and returns the phone. `sock.user.id` surfaces with this shape more widely under v7 (fresh QR pair returned `447547000079:3@s.whatsapp.net`), and the strict-regex implementation was silently returning null for it. Two new test cases lock in the new shape; a third asserts the non-digit-prefix rejection still fires.

## [0.29.2] - 2026-04-22

Point-release off v0.29.1 to pick up a single operator-visible fix: secrets written via the admin CLI are now picked up by the running daemon without a restart. Caught in real-world use — operator updated a WordPress Application Password, the next `shell_exec` from the LLM kept injecting the stale value.

### Fixed

- **CLI-written secret changes were invisible to the running daemon until restart.** `EncryptedFileBackend` decrypted the store once and held it in memory for the process lifetime; the admin CLI talks directly to the backend, so writes from `sycamore secret set` bypassed the daemon's cache entirely. Fix: `stat` the file before every op and reload when `mtimeMs` has advanced since our last load. The scrypt-derived key is still cached for the process lifetime (keyed by the file-scoped salt, which doesn't change across normal writes), so reloads skip the KDF and pay only an AES-GCM decrypt. After a persist we stamp our own mtime so the next op doesn't round-trip through decrypt on a cache that's already fresh. Regression-tested: cross-instance writes (added, updated, deleted secrets) are visible to a long-lived instance without reconstruction. Removes the "requires daemon restart" concurrency caveat.

## [0.29.1] - 2026-04-22

Post-v0.29.0 refinements landed in the same day, driven by operator feedback while playing with the new secrets subsystem end-to-end. No milestone work — polish and visibility fixes. Secrets round-trip validated against real WhatsApp traffic: operator stored a value via the admin CLI, Coop retrieved + injected it via `shell_exec` with env-var injection from a WhatsApp conversation, value never appeared in argv / command string / audit logs.

### Fixed

- **`sycamore.toml` loaded twice on every CLI invocation.** `registerChatCommands` computed its `--socket` option default eagerly, at commander's registration time, via a function that loaded the TOML. That load fired on every CLI invocation — even `sycamore secret list`, `sycamore model list`, or anything else that had nothing to do with chat. Two fixes: compute the chat socket default lazily inside the action handler (not at `.option()` registration), and memoise `loadTomlConfig` per-path process-lifetime so repeated calls within one invocation share a single load. Every CLI invocation now emits exactly one "loaded sycamore.toml" line. New `clearTomlConfigCache()` export for tests that want to observe re-parsing.

### Added

- **Startup banner always shows secrets state.** Operator with no `SECRETS_PASSPHRASE` set was seeing no mention of secrets at all in the startup output — silent by design (the "don't nag fresh installs" rule), but unhelpful because operators couldn't tell whether the subsystem was available. New `Secrets` section in `renderStartupSummary` alongside Providers, Aliases, Tools. Three states, always visible: `not configured` (+ hint to set `SECRETS_PASSPHRASE`), `incomplete` (`[secrets]` set but passphrase missing), `ready` (+ path to the encrypted store). Doesn't downgrade the fail-loud posture for misconfiguration — wrong passphrase still refuses to start the daemon. Required `initSecretsBackend` to return `{ backend, status }` instead of just the backend; callers (app.ts, CLI) destructure the new shape.
- **Passphrase-generation guidance in `.env.example`.** Three one-liners (`openssl rand -base64 32`, `openssl rand -hex 32`, `tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32`) plus practical guidance on length, character set, shell-safety, and the fact that rotating the passphrase invalidates the existing store (no automated re-key in v1). Lives next to the existing `SECRETS_PASSPHRASE` line so first-time setup is discoverable.

## [0.29.0] - 2026-04-22

**M20 Secrets subsystem — end-to-end.** Agent-level credential storage with a pluggable backend, admin CLI, four LLM-callable tools, and `shell_exec` env-var injection so secret values never ride the command line. Encrypted-file backend is the v1 default (AES-256-GCM + scrypt); future adapters (pass, KeePassXC, Vault, …) plug into the same interface.

### Added

- **M20.1 Backend contract (`SecretsBackend`) + in-memory implementation.** Four operations — `get`, `list`, `set`, `delete`. `SecretEntry` (with value) and `SecretListEntry` (values stripped) shapes. In-memory backend for tests and for call sites that want a disk-less backend.
- **M20.2 Encrypted-file backend.** AES-256-GCM ciphertext + scrypt-derived key + per-write IV freshness (regression-tested — GCM is catastrophically broken under IV reuse), file-scoped salt so the derived key caches cleanly, atomic write via temp-rename, file mode 0o600, JSON envelope with `version`/`kdf`/`salt_b64`/`iv_b64`/`auth_tag_b64`/`ciphertext_b64` for inspectability at the metadata layer. Error surfaces name the file path + the likely cause (wrong passphrase vs corrupted file vs future-version envelope).
- **M20.3 Config wiring.** `SECRETS_PASSPHRASE` env var in `.env.example`. `[secrets]` section in `sycamore.toml` with `backend` + optional `file` override. `initSecretsBackend` helper shared between daemon bootstrap and admin CLI: unconfigured → silent null; half-configured → warn + null; fully configured → liveness probe (force decryption) + throw on failure. Loud-failure-at-startup posture for misconfiguration.
- **M20.4 Admin CLI `sycamore secret`.** Five subcommands: `list`, `get <name>`, `set <name> --value|--from-env|--from-stdin [--label]`, `delete <name> [--force]`, `import --from-env <VAR> --as <NAME>`. `set` requires explicit value-source (zero or more than one source is a clear error). `delete` requires `--force`. `import` is the bootstrap utility for operators migrating env-var-stored credentials into the store without retyping.
- **M20.5 Secret tools.** `secret_get`, `secret_list`, `secret_set`, `secret_delete` — factory-built tools that close over the configured backend. `set` + `delete` gated to `conversation` flow only (trust-adjacent mutations happen where the operator is watching). Shared validation at the tool edge via `src/secrets/validation.ts` — backends stay dumb; name-shape enforcement lives in one place. Audit-logging per the planning doc's "every access is logged" rule. Absent backend → tools unregistered; LLM doesn't see them.
- **M20.6 `shell_exec` env-var injection.** New optional `secrets: { ENV_VAR: "secret_name" }` field on `shell_exec`'s input schema. At dispatch time each named secret is resolved from the backend and set as the matching env var in the child process BEFORE spawn. Raw value never on argv, never in the command string, never in audit logs beyond `WP_PASSWORD from secret vulnz_password`. Fail-closed on missing secret (command does not run). The preferred pattern over `secret_get` for custom tools — the LLM's blast radius stays zero.
- **M20.7 Docs.** `.env.example` (`SECRETS_PASSPHRASE`), `templates/sycamore-sample.toml` (`[secrets]` section), README quick-start blurb updated.
- **M20.8 End-to-end smoke test.** `tests/secrets-end-to-end.test.ts` exercises operator-set → daemon-start → tool-get → shell-inject → restart round-trip, wrong-passphrase startup refusal, unconfigured-backend tool-layer behaviour, and a rotation sequence across two daemon restarts. The "does the whole thing still work?" gate.

### Changed

- **`shellExecTool` is now `createShellExecTool(options)`.** Existing `shellExecTool` export retained as the no-backend default for back-compat; call sites that want secrets injection go via the factory. `src/app.ts` does.

**M28 LocalProvider + model catalogue + context-window plumbing, end-to-end.** Sycamore can now chat with a LAN-hosted Ollama-compatible endpoint, maintains a cross-provider browsable catalogue of every model it might dispatch to, validates aliases against the catalogue at startup, scales consolidation thresholds by context window, and refuses to dispatch requests that won't fit. Plus M29 (per-alias prompt scoping) fully planned and parked for later, npm-pack smoke testing, real-hardware observations against Hailo on a Pi 5, and one latent cron-disable bug found and fixed during smoke testing.

### Fixed

- **Cron disable now actually stops pending iterations.** Surfaced during M14 smoke testing: `queryDueCrons` correctly filters by `enabled = 1` so no new trigger_queue rows get enqueued after a disable, but any trigger already sitting `pending` in the queue still ran. `runTrigger` now checks the originating cron's `enabled` flag at the top of dispatch — pending triggers whose cron has since been disabled are marked `skipped` with a readable `last_error` and no LLM call is made. In-flight work (already past the check) completes as before; only genuinely-pending-but-not-yet-started work is short-circuited. Matches standard "disable is prospective" semantics. Non-cron triggers skip the lookup entirely; cron triggers whose parent row has been deleted outright proceed past the check (downstream handling takes over — nothing to compare against). 4 new tests covering the four branches.

### Added

- **M28.8 Pre-flight context-window check in LocalProvider.** The qwen2:1.5b overflow from earlier testing was caused by the memory stack exceeding the model's actual context window (Hailo-compiled HEFs often have a baked-in seq_len much smaller than the upstream model nominally supports). Without a pre-flight check, the request reaches the provider and comes back as a cryptic "cache size was reached" 500. With the check, Sycamore refuses to dispatch and reports the breakdown to the operator. New `src/providers/request-size.ts` exports `estimateRequestTokens` (system / messages / tools breakdown, chars÷4) and `checkRequestFitsContext` (returns human-readable error message or undefined). `LocalProvider.send` now consults the catalogue at request time — when the target model's ctx is known and the estimate exceeds it, throws before the fetch. Error surface names the target model, the ctx budget, the estimated size with per-section breakdown, and actionable suggestions (reroute alias, trim memory, drop tools, override context_tokens). Catalogue access via new `tryGetModelCatalogue()` — returns undefined when catalogue isn't initialised rather than throwing, so unit tests that bypass catalogue init keep working. 13 new tests (11 for the estimator + checker, 2 for LocalProvider integration).
- **M28.6 Context-window-aware consolidation threshold.** The fix for the qwen2:1.5b context overflow observed on 2026-04-21. New `[memory.consolidation].threshold_pct` TOML key — a percentage of the active conversation's chat-alias context window. When set AND the catalogue knows the model's ctx, `threshold_pct * ctx / 100` overrides the legacy absolute `threshold_tokens`. A cron routed at a 32k qwen2 with `threshold_pct = 40` consolidates at 13107 tokens; the same alias pointed at a 200k Anthropic model consolidates at 80000. Legacy configs that only set `threshold_tokens` behave identically to before. New `src/memory/threshold-resolver.ts` is the single source of truth — falls back to the absolute threshold when the alias can't be resolved, the catalogue is absent, or the model's ctx is unknown (all soft-fail, logged at debug). `ConsolidationConfig` gains optional `thresholdPct`; `PostTurnMaintenanceContext` and `TriggerRunnerDeps` both gain optional `catalogue` plumbing. Wired through app.ts → ChatSocketServer → post-turn + app.ts → Scheduler → trigger-runner → post-turn so every Flow A surface inherits the per-conversation resolution. TOML parse-time validation: threshold_pct must be (0, 100]. Commented example added to `templates/sycamore-sample.toml` documenting the knob. 11 new tests (7 resolver + 4 TOML). Diagnostic readouts (socket /info, `conv show`) continue to show the raw `thresholdTokens` value — updating those to show the per-conversation resolved number is a follow-up.
- **M28.5 Startup alias validation.** The daemon now consults the model catalogue at boot and refuses to start when an alias references an unknown provider or an unknown model on a known provider. `src/providers/alias-validation.ts` walks every alias, resolves chains to their concrete `provider/model` target, and checks against the catalogue. Severity model distinguishes hard errors (config is wrong) from soft warnings (catalogue couldn't verify). Hard errors include unknown-provider, unknown-model on a successfully-listed provider, and unresolvable alias chains — each with a fixup hint (registered providers list, available-models-on-this-provider list, or cycle-check hint). Soft warnings fire when the target provider's `listModels()` errored (transient network, LAN reachability, rate limit) — daemon keeps booting because the alias might be fine and blocking on a flaky upstream would be worse than letting first-use surface the real error. `ModelCatalogue` extended with `getProviderStatus(name)` and `knownProviderNames()` so the validator can distinguish those cases. Wired into `app.ts` after `initProviders` + `buildAliasMap` — catalogue is now initialised at boot (via `initModelCatalogue`, feeding in the registered providers + alias map + operator overrides + cache path). 10 new tests — happy path, the three hard-error cases, the soft-warning case, and the mixed-issues case.
- **M28.4 `sycamore model list` + `sycamore model show` CLI.** The catalogue is now inspectable from the admin CLI. `sycamore model list` renders an openclaw-parity six-column table (Model / Input / Ctx / Local / Auth / Tags) of configured + aliased models; `--all` dumps every model the providers expose; `--refresh` busts the 24h remote cache before listing; `--provider <name>` filters to one provider. `sycamore model show <id>` prints the full record for a single model. The CLI instantiates its own `ModelCatalogue` per invocation — loads the TOML, registers providers via the shared `initProviders` (extracted from `app.ts` into `src/providers/init.ts` so both the daemon and the CLI can use it), builds the catalogue, renders, exits. `initProviders`'s per-provider `log.info` messages downgraded to `log.debug` (the daemon's startup banner already renders the same info; the CLI doesn't want duplicate noise before its output). 15 new tests across `tests/cli-model.test.ts` — formatters + filter logic.
- **M28.3 Model catalogue data layer.** New `src/providers/catalogue.ts` — cross-provider browsable map of every model Sycamore might dispatch to, keyed by `provider/model`. Each entry carries openclaw's six columns: `id`, `modalities?`, `contextTokens?`, `local`, `auth`, `tags`. Builds lazily on first access (concurrent callers share the in-flight build); 24h disk cache to `~/.sycamore/data/model-cache.json` for remote providers; LocalProvider entries never cached (operators pull/delete Ollama models at will — stale cache would lie). Provider-level `isLocal` flag on `ModelProvider` drives the `local` column and the cache-skip rule; concrete `hasAuth()` method drives `auth` (default true, providers override if they want to signal malformed creds). Precedence for `contextTokens` + `modalities`: operator override > provider-reported > hardcoded default > undefined. Hardcoded defaults live in `src/providers/model-defaults.ts`, keyed by model-family substring with longest-prefix-match (so `qwen2.5-instruct:1.5b` hits the `qwen2.5` row not the `qwen2` row — surfaced during real-hardware testing when cortex had both qwen2 generations loaded). Operator overrides parsed from `[providers.<name>.models."<id>"]` TOML sections via new `parseModelOverrides` helper (unlike `parseLocalProviderConfigs`, this does NOT skip reserved names — operators are free to override Anthropic / OpenRouter per-model settings). Tags computed from the alias map: `"default"` when the `default` alias resolves here, `"configured"` when any alias points here, `"alias:X"` per referring alias. Provider failures during build are caught + logged (flaky provider doesn't take the whole catalogue down). Not wired into `app.ts` yet — M28.4 (CLI) and M28.5 (startup alias validation) are the first consumers. Module-level singleton via `initModelCatalogue` / `getModelCatalogue`; class also exported for ad-hoc use and tests. 44 new tests across three new test files.
- **M28.2 `listModels()` on every provider.** New optional method on the abstract `ModelProvider` (default returns `[]` so providers that don't override drop out of the catalogue cleanly). Three overrides land in this commit, all using plain `fetch` for uniform mockability: `AnthropicProvider.listModels()` hits `/v1/models` with pagination via `after_id` (Anthropic's API omits context windows and modalities, so the catalogue's defaults table fills those in later); `OpenRouterProvider.listModels()` hits `/api/v1/models` and carries `context_length` + best-effort `input_modalities` through (handles both the modern `architecture.input_modalities: string[]` shape and the legacy `architecture.modality: string`); `LocalProvider.listModels()` hits `/api/tags` prefixed with the provider's configured name so multi-host deployments (cortex/... + engram/...) produce unambiguous ids. New `ModelInfo` interface on the base class shapes the return type. No catalogue yet — this is just the data layer. 24 new tests across all four provider test files (real cortex /api/tags response captured verbatim as fixture). Full suite 1344 tests.
- **M28.1 LocalProvider class — Sycamore can chat with a LAN-hosted Ollama-compatible endpoint.** New `src/providers/local.ts` speaks Ollama-native `/api/chat` (OpenAI-compat mode reserved for later), driven by `[providers.<name>]` sections in `sycamore.toml`. Constructor takes `{ name, baseUrl, apiKey?, protocol? }`; capabilities are `{ streaming: false, cacheControl: false, nativeTools: false }` — tool definitions and non-text content blocks passed in are dropped with a warn log. Two load-bearing design points from 2026-04-21 Pi hardware testing: always sends an explicit `num_predict` (runtime defaults may be uncapped, yielding runaway generation on open-ended prompts), and warns when `done_reason` comes back as `"length"` so operators can tell a natural stop from a length-capped one. `parseLocalProviderConfigs` in `src/config/toml.ts` extracts the declarations — reserved names (anthropic, openrouter) skipped silently; sections with no `base_url` (e.g. future M28.3 `[providers.<name>.models.<id>]` overrides) skipped rather than erroring. 22 provider tests + 11 parser tests + commented `[providers.cortex]` example in `templates/sycamore-sample.toml` documenting the pattern for future operators.
- **`npm pack` shape smoke test.** `tests/npm-pack-shape.test.ts` parses the manifest from `npm pack --dry-run --json` and asserts the tarball shape an operator running `npm install -g @headwalluk/sycamore` would receive: `bin/sycamore` present with the executable bit set, every template `src/provision.ts` expects on first run (`SOUL.md`, `SAFETY.md`, `memory/core.md`, the two memory dir `.gitkeep` files, `sycamore-sample.toml`), the avatar asset, `LICENSE` + `README.md` + `package.json`. Also guards against leaks (`var/`, `tests/`, `.env`, `tsconfig.json` etc.) and fails if any top-level path falls outside the declared `files` allowlist. 8 tests, runs in ~3.5s, no side effects (dry-run produces no tarball on disk). Conditional check on `dist/app.js` + `package.json` `main`/`bin` resolution skips with a clear diagnostic when dist/ isn't built rather than failing mysteriously.

### Changed

- **M24 template file provisioning.** The ~130-line inline TOML literal that `src/app.ts` used to write `~/.sycamore/sycamore.toml` on first run moves out into `templates/sycamore-sample.toml`, alongside the existing `SOUL.md` / `SAFETY.md` / `memory/core.md` templates. First-run provisioning now routes through the same `provision()` function as every other template — "copy if absent, never overwrite operator edits". `package.json` gains an explicit `files` allowlist (`bin/`, `dist/`, `templates/`, `assets/`) so installed copies of Sycamore via npm carry the template file; verified via `npm pack --dry-run`. No runtime behaviour change — the template has always been fully-commented-out defaults, and the loader still reads the same file at the same path. 1 new test confirms the shipped template parses via `loadTomlConfig()` as a cheap CI defence against a future operator seeding a broken template on first install.

## [0.27.1] - 2026-04-19

### Fixed

- **Conversational cron overlap guard — `flock -w 0` semantics.** v0.27.0 wired cron dispatch but only honoured the skip-if-running policy for system crons. Conversational crons instead enqueued a fresh `trigger_queue` row on every due fire, so a cron on a tight schedule behind a slow LLM call would pile up pending triggers until the conversation drained — not the intent of the cron overlap policy. Fix: new `hasInflightCronTriggerForJob(db, cronJobId)` query checks whether a prior fire of the same cron is still pending or processing, and the scheduler's conversational-cron branch now skips + advances `next_fire_at` (via `advanceSkippedCron`) when true. Only one instance of a given cron is ever in flight; matches the default policy. 7 new tests cover the query predicate across trigger states (pending, processing, done, failed) and confirm it distinguishes between cron jobs on the same conversation.

## [0.27.0] - 2026-04-19

**M14.3 + M14.5b — conversational cron dispatch + admin CLI.** Cron-scheduled conversational turns now actually fire. The scheduler has been finding due crons for weeks but only logging "dispatch not yet wired"; this release lands the real dispatch path for conversational-mode crons, plus the remaining admin CLI commands (`create` / `enable` / `disable` / `delete` / `test`) so operators can maintain a cron vocabulary end-to-end from `./bin/sycamore`. System-mode crons (M14.4) remain deferred — they now record a `skipped` status and advance `next_fire_at` instead of being re-picked every tick.

### Added

- **`src/scheduler/cron-dispatch.ts`.** `dispatchConversationalCron(deps, cron)` resolves the principal's most-recent active conversation — across any surface — and enqueues a `cron`-kind trigger into `trigger_queue`. If the principal has no active conversation yet, a fresh native one is created so the operator sees the cron's first message next time they open a chat surface. Gateway conversations (WhatsApp) pick up naturally when they're the most-recently-updated surface, so the reply goes back via that transport. The existing trigger runner + M27.5's post-turn maintenance chain handle the Flow A round-trip. `advanceSkippedCron` shares the cron-row advancement logic between the conversational path and the eventual system path.
- **Scheduler dispatch for conversational crons.** `runTick` now calls `dispatchConversationalCron` for each eligible conversational cron, signalling itself via `onTriggerEnqueued` so the enqueued trigger fires sub-second rather than waiting for the safety-net tick. System crons still log `not yet wired` (M14.4) but now also advance `last_status = skipped` so they aren't re-picked every tick.
- **`sycamore cron create | enable | disable | delete | test`.** Completes the admin CLI vocabulary started at M14.5a. `create` validates the schedule expression (via `cron-parser`), mode, and principal existence; conversational-mode requires `--principal` + `--prompt`, system-mode requires `--handler`. `enable` recomputes `next_fire_at` from now so a long-paused cron doesn't back-fill. `delete` refuses an enabled cron without `--force`. `test` fires a conversational cron immediately, bypassing the schedule (the trigger_queue row lands for the daemon's next tick to dispatch). Short-id prefix matching supported on all subcommands via a shared `resolveCronId` helper. 9 new tests.

### Fixed

- **libsignal noise filter: "Removing old closed session" prefix.** Fifth known-libsignal prefix added to `silenceLibsignalNoise` after Paul spotted multi-line `SessionEntry { ... }` dumps leaking into the console again post-0.26.0. Same code path (session_record.js) as the existing "Closing session:" prefix but a different message — libsignal emits this one when it evicts a stale closed session from its ring buffer. Harmless (normal libsignal housekeeping) but unreadable in the log; the filter now drops it too. 1 new test.

## [0.26.0] - 2026-04-19

**M26 — shared slash-command dispatcher.** Slash commands now work over WhatsApp from the operator's paired account. `/info`, `/models`, `/model`, `/model <alias>`, `/new`, `/rename`, `/help` — the admin verbs Paul wanted on the phone, landing as plain-text replies that bypass the LLM loop entirely. Dave's `/info` on WhatsApp still goes to the model as literal chat text; owner-only guard keeps admin verbs admin-only. The plumbing underneath is a new `src/chat/commands/` module — surface-agnostic parser + dispatcher + typed Result payloads + CLI / plain-text formatters + per-surface allow-list + owner-guard predicate — that future gateways (mail, MQTT) plug into without re-implementing the grammar. The CLI's REPL migrates to the shared parser and picks up a new verb in the process: `/model` with no argument now reports "Model: &lt;resolved&gt; (alias: &lt;alias&gt;)" instead of printing a usage line, matching what the same verb does on WhatsApp.

### Added

- **`src/chat/commands/` — parser, dispatcher, types, formatters, allow-list, owner-guard.** Surface-agnostic module that any chat-style surface can plug into. `parseSlashCommand(text) → Intent` is pure; `dispatchIntent(intent, ctx) → Result` runs backend logic (DB queries, LLM calls for dream / auto-title) against a `DispatchContext` the caller builds. `formatForCli(result) → string[]` and `formatForPlain(result) → string` turn the same Result into surface-appropriate output. `allowedIntentKinds(surface)`, `helpCommandsFor(surface)`, and `isOperatorContact(contact, operatorPrincipalId)` provide the per-surface policy gates. 79 new tests across parser (25), dispatcher (21), allow-list (11), formatters (13), owner-guard (4), plus surface-integration in the WhatsApp and socket suites.
- **WhatsApp slash commands (M26.5).** `routeInbound` now detects slash-prefixed inbound from the operator's paired account, dispatches via the shared module, and replies via the connector's `sendText`. Three gates: the `slashCommands` deps bundle must be provided on `RouteInboundDeps`, the message must start with `/`, and the resolved contact must pair to the operator principal. Non-operator slash messages fall through to normal chat — their `/info` is just a message that starts with a slash. Commands outside the WhatsApp allow-list (`/capture`, `/dream`, `/quit`) return a plain-text "not available here" reply listing the allowed set. A new `slash_handled` outcome variant reports the intent kind and affected conversation id.
- **`/model` (no argument) on both surfaces.** Complements `/models` (lists available) and `/model <alias>` (switches) with a "what am I using right now?" verb — returns "Model: &lt;resolved&gt; (alias: &lt;alias&gt;)". Implemented via a new `show_model` client → `model_show` server socket message pair, with the server-side handler delegating to the shared dispatcher.
- **CLI parser migration (M26.6).** `handleSlashCommand` in `src/cli/commands/chat.ts` now parses via `parseSlashCommand` rather than its own ad-hoc tokeniser. Intent → typed socket message mapping preserves the existing socket protocol. `/quit` and `/help` stay surface-local; other verbs continue to round-trip to the server as they did before. A new private `buildDispatchContext` helper in the socket server lets future handlers delegate to the shared dispatcher.
- **`docs/whatsapp.md` section on slash commands.** Lists the verbs available over WhatsApp, the owner-only guard behaviour, and the verbs explicitly dropped from that surface.

## [0.25.2] - 2026-04-19

**M27 — per-contact short-term memory + post-turn maintenance parity.** The headline change is a refactor of how short-term memory is scoped: previously a single pool shared across every interlocutor, now keyed per contact under `short-term/<contact_id>/`. Each conversation's assembled prompt stays focused on "what Sycamore has been discussing with this person" rather than mixing in every recent summary from every other conversation. Framing is context-focus, not privacy — everyone on a Sycamore node is on the same team. Paired with the refactor, every gateway-originated conversation (WhatsApp today, future transports) now runs the same post-turn compression + auto-title + consolidation chain the CLI has always had; historically the scheduler's trigger runner skipped that chain entirely, so WhatsApp conversations grew unbounded without ever summarising. Two bugs surfaced during live verification got fixed in the same release: a SQLite-specific migration fault that only triggers on populated DBs, and a cross-surface auto-resume bug where a fresh `sycamore chat` could silently attach to the operator's most-recent WhatsApp conversation.

### Fixed

- **M27.D5 native-origin flows no longer auto-resume gateway conversations.** Surfaced during M27.7 verification: opening `sycamore chat` landed Paul in the middle of his most-recently-updated WhatsApp conversation rather than starting / resuming a CLI one. Three query sites carried the bug, all picking "most-recent-active conversation for this principal" without filtering by `gateway_kind` — the socket welcome (`src/socket/server.ts:298`), the socket `/chat` message handler when no `conversation_id` is supplied (`src/socket/server.ts:770`), and the `/events` HTTP route when no `conversation_id` is supplied (`src/http/routes/events.ts:66`). All three now `.whereNull("gateway_kind")`, so native-origin surfaces only pick up native conversations. Gateway conversations (WhatsApp today, future transports) stay isolated to their origin surface. The HTTP `/chat` route was already correct — it creates a fresh conversation rather than auto-resuming. 4 new targeted tests pin the behaviour. Bug predates M27 but became visible once M27.5 put Paul on both surfaces in quick succession.
- **M27.2 migration now runs on populated SQLite DBs.** Hotfix to the `20260419110000_add_conversation_contact_id` migration. Using `.references("id").inTable("contacts")` on the new `contact_id` column made Knex's SQLite dialect recreate the whole `conversations` table to add the FK constraint, and the recreate fails at DROP on a populated DB because `turns.conversation_id` FKs back into `conversations` — the implicit DELETE during DROP can't null those out, and the pragma that would disable FK enforcement is a no-op inside a transaction (where Knex migrations run). Tests didn't catch it because `createTestDb()` applies migrations against an empty in-memory DB so there's nothing in `turns` yet. Column is now declared as plain `TEXT` without the DB-level FK; app-level enforcement via `resolveContactForConversation` and the creation paths that populate it still keep bogus ids out. The migration-inspection test updated to reflect the new shape; the other three backfill tests are unchanged.

### Notes

- **M27.8 investigation: CLI 160% is not a bug.** `/info` estimator and `consolidateIfNeeded`'s threshold check both use the same `estimateConversationTokens(db, convId, watermark)` function, which already prefers shadow-column summaries over raw field content — so they can't disagree on what a conversation weighs. Inspecting live dev DB state: `memory_strategy_state` shows multiple CLI conversations consolidated successfully (watermarks advanced, `last_consolidated_at` set), and the dream process has run once (`short_term_files_processed: 8`) clearing the pool. What _hasn't_ fired is idle-timeout consolidation — `idle_timeout_minutes` is parsed from TOML in `src/config/toml.ts:77` and documented in the template but no code consumes it, so a conversation that crosses threshold between turns stays over-threshold until the next message arrives. The "160%" observation is consistent with an over-threshold idle conversation waiting for the next turn to trigger consolidation. There's also a race between `/info` rendering current-turn state and the fire-and-forget post-turn maintenance chain, which could briefly show over-threshold immediately after a reply before consolidation's watermark update lands. Neither is a bug in the consolidation pipeline. _Idle-triggered consolidation is a worthwhile follow-up improvement; captured as a pending idea rather than part of M27._

### Changed

- **M27.6 per-contact short-term memory in `standard-2026-04`.** The strategy assembler now reads `short-term/<contact_id>/*.md` when the scope carries a `contactId` (populated by `buildChatRequest` from `conversations.contact_id`), on top of any grandfathered `.md` files still sitting directly in `short-term/` (pre-M27.6 shared pool). The consolidator (`consolidateIfNeeded` and `finalizeConversation`) writes to the same per-contact subdir, falling back to the root when a conversation's `contact_id` is NULL (legacy). The dream executor walks both layers — root files plus every contact subdir — promoting aged content into the (still-global) `long-term/` pool, so cross-contact themes still feed the agent's long-term knowledge. `MemoryScope` gains an optional `contactId` field; task iterations stay skipped as before, and handler flow (no contact) reads only the grandfathered pool. Memory-snapshot fingerprinting includes the per-contact mtimes so the cache invalidates correctly when a new file lands in any subdir. 4 new assembler tests + existing coverage still green.

### Fixed

- **M27.5 WhatsApp (and every other gateway-originated) conversation now runs post-turn maintenance.** The chat socket has always wrapped every completed turn with a background job: compression sweep → auto-title → consolidate-if-needed. The scheduler's trigger runner — which dispatches every WhatsApp turn, every cron-fired conversational turn, and every future gateway/event turn — didn't run any of it. WhatsApp conversations were growing unboundedly: no field-level compression, no auto-generated title, no threshold-driven consolidation into short-term memory. The entire three-step chain is now extracted into `src/chat/post-turn.ts` as `runPostTurnMaintenance`, taking a single `PostTurnMaintenanceContext` and an optional `onTitleChanged` callback for socket-style rename notifications. Both the chat socket and the trigger runner now invoke the same helper after `completeTurn`, so every Flow A surface inherits identical behaviour. `TriggerRunnerDeps` grows to carry `shortTermDir`, `compressionSweepConfig`, `consolidationConfig`, and `autoTitleConfig` — wired in `src/app.ts` from the same TOML-loaded objects the socket uses, so the two dispatch paths stay in sync by construction rather than by convention. 3 new tests + existing socket coverage still green.

### Added

- **M27.4 `sycamore conv show <id>` — enhanced diagnostic view.** The existing conversation-show command now includes (a) the resolved contact — name, slug, short id — so the operator can see which short-term subdir a conversation keys on, (b) the gateway pair (`gateway_kind` / `gateway_peer_id`) or `(native)` for socket/HTTP conversations, (c) a "Memory" block with the live token estimate against the configured consolidation threshold (mirroring what `/info` shows in the interactive CLI), the consolidation watermark, the last-consolidated timestamp, and the active strategy name. Consolidation threshold read from `sycamore.toml`'s `[memory.consolidation]` section with a hard-coded 8000-token default. The diagnostic surface that makes M27.5 + M27.6 verifiable end-to-end — the operator can eyeball whether consolidation has actually fired on a given conversation without digging through strategy-state JSON by hand.
- **M27.3 contact resolution at conversation creation.** New helper `resolveContactForConversation` in `src/contacts/queries.ts` accepts either a gateway source (`gatewayKind` + `gatewayPeerId`, resolved via `contact_identifiers`) or a native source (`principalId`, resolved via the self-contact linkage) and returns the matching `ContactRow`. The shared `createConversation` in `src/chat/turn-manager.ts` now auto-populates `contact_id` from the principal's self-contact when not supplied by the caller, so the socket server, HTTP chat route, and `/events` endpoint all get the new column populated without touching their signatures. `/events` also switches from a direct `conversations.insert` to `createConversation` for consistency with the other native-creation paths. Gateway creation paths (the WhatsApp inbound router) pass `contact_id: resolved.contact.id` explicitly since they already have the contact in scope at the insert site. Test principals without a self-contact still work — column is nullable, `contactId` resolves to NULL, and M27.1's invariant only needs to hold in code that care about per-contact scoping. 7 new tests.
- **M27.2 `conversations.contact_id` column.** Denormalised FK onto `conversations` pointing at the conversation's contact (the operator's self-contact for native conversations, the resolved address-book contact for gateway conversations). New migration `20260419110000_add_conversation_contact_id` adds the nullable column with an index, and backfills existing rows in two passes: gateway conversations resolve via `contact_identifiers` matching `(kind, value, gateway_allowed=1)`; native conversations resolve via `contacts.principal_id = conversations.principal_id`, relying on M27.1's self-contact guarantee. Gateway conversations whose identifier is missing or not `gateway_allowed` are left NULL and logged rather than failing the migration — the inbound router's runtime gate meant they shouldn't exist in the first place. The column stays nullable until M27.3 wires up-front population at conversation-creation time and we've verified no NULLs slip through. 4 new integration tests walk migrations step-by-step (pre-target, insert data, run target, assert) to exercise the backfill paths that `createTestDb`'s all-at-once application would otherwise miss.
- **M27.1 self-contact invariant.** Every principal now has exactly one paired contact via `contacts.principal_id`, so per-contact short-term memory (the M27 refactor in progress) has a single stable id to key on regardless of whether a conversation came in from the CLI (authenticated principal) or a gateway (address-book contact). A new Knex migration (`20260419100000_backfill_principal_self_contacts`) does two things: backfills a self-contact row for every existing principal that lacks one (slug derived the same way the admin CLI derives it; bio_path set even though the bio file is optional), then adds a portable unique index on `contacts(principal_id)`. The unique index uses plain `UNIQUE` rather than a partial WHERE — SQLite/Postgres/MariaDB all treat NULLs as distinct in unique indexes per ANSI SQL, so contacts with no linked principal (external peers) still coexist freely. A new `ensureSelfContact` helper in `src/contacts/self-contact.ts` is idempotent and transaction-safe; it's called from (a) `sycamore principal create` in the same transaction as the principal insert, so the invariant holds from birth for user-kind principals, and (b) the dev-bootstrap `resolveOperatorPrincipal` path, so first-run dev mode and rolled-back-backfill states both self-heal. Gateway-kind principals (daemons, not humans) deliberately don't get a self-contact — they never hold conversations. 13 tests.

### Fixed

- **Operator-principal resolution now prefers the real operator in dev mode.** Follow-up to v0.25.1's WhatsApp tool-loop work. `ensureDevPrincipal` always returned the seeded `Developer` row in dev mode, even after the operator had created their own principal via `sycamore principal create`. The CLI chat surface hid this because its socket uses SO_PEERCRED to authenticate the connecting Unix user and maps directly to their principal — gateway-originated conversations (WhatsApp, future cron-fired turns, future event triggers) bypass that and inherit whatever the daemon's single `principalId` pointer is. With `Developer` stamped on WhatsApp conversations and tasks owned by the operator, `task_list` and other ownership-filtered tools returned empty from WhatsApp while working fine from the CLI. The function is now `resolveOperatorPrincipal` and, in dev, prefers any non-`Developer` principal row when one exists, falling back to creating/returning the `Developer` seed only when no operator principal has been created yet — first-run dev bootstrap still works without CLI steps.

## [0.25.1] - 2026-04-18

Hotfix patch release. Two related changes surfaced by the first real WhatsApp chat sessions against v0.25.0: gateway-originated turns were dispatching through the scheduler's trigger runner, which was quietly skipping tool execution. Adding a triggers-capture flag first (as a diagnostic tool for the "is `shell_exec` actually on the request?" question) confirmed the request shape was fine, pointing to a missing tool loop on the dispatch side. The fix brings the trigger runner in line with the chat socket and HTTP chat route — they were already using the shared `dispatchWithToolLoop` helper; the scheduler dispatch path wasn't.

### Added

- **`[capture].triggers` flag.** When `true`, every scheduler-dispatched Flow A trigger (WhatsApp inbound today, cron-fired conversational turns and future event triggers tomorrow) writes its canonical request + response (or error) to `var/captures/` as `trigger-<conversation>-<trigger>-<timestamp>-*.json`. Parallels `[capture].iterations` for Flow B. Off by default — the writer is a no-op when disabled so there's no runtime cost in normal operation. Primary motivating use case: confirming which tools were actually on the request when a gateway-originated chat behaves unexpectedly (e.g. "is `shell_exec` really missing?"). New module `src/scheduler/capture.ts` mirrors `src/tasks/capture.ts`.

### Fixed

- **Trigger runner now executes tools.** Latent bug uncovered by the WhatsApp gateway: the scheduler's trigger runner dispatched `buildChatRequest` through a one-shot `provider.send(...)` and then called `completeTurn`, with no tool-execution loop. Any `tool_use` block the model returned was persisted verbatim, no handler ran, and the conversation turn completed without a `tool_result` ever making it back to the model. Symptom in WhatsApp: "Can you calculate 123 + 456?" → the trigger processes cleanly per the log, but the peer receives the model's pre-tool-call text (or nothing), because the `calculate` tool was never invoked. The chat socket and HTTP chat route had the right shape all along — `dispatchWithToolLoop` in `src/chat/dispatch.ts` — they just weren't shared with the scheduler dispatch path. The trigger runner now uses the same helper, threading the tool registry and a full `ToolContext` (`env`, `principalId`, `conversation`, `taskServices`) through `TriggerRunnerDeps`. Same behavioural surface as the socket — `tool_use` → execute → `tool_result` → loop, up to `DEFAULT_MAX_TOOL_ROUNDS`. Stored assistant blocks are now `allContent` (interleaved rounds) rather than just the final response's content, matching what the chat socket already persists so history reconstruction produces the proper interleaved sequence.

## [0.25.0] - 2026-04-18

WhatsApp gateway end-to-end (M16). Sycamore can now pair with a real WhatsApp account, receive inbound messages from allow-listed contacts, process them through Flow A as `human` triggers, and push the assistant's reply back out to the peer — with a "typing…" indicator visible on the human's phone for the duration of the LLM turn. The operator can also invoke outbound sends explicitly from the LLM via the `whatsapp_send` tool, or from the admin CLI for smoke-testing.

Shipped during a single working day of collaborative build + verification: mapping Baileys' API against Sycamore's conventions, autonomous build of the core modules, real pairing against a physical Android handset, end-to-end round-trip testing, and a handful of small-but-load-bearing refinements discovered only by talking to a real WhatsApp server (handshake-ready waiting, browser-identifier selection, LID JID resolution, scheduler-wake signalling, libsignal noise filtering).

### Added

- **`baileys@6.7.21` + `qrcode-terminal@0.12.0` dependencies.** Pinned to exact versions — Baileys moves fast and breaking changes between minor versions are not unusual. Upgrading is a deliberate operator decision, not a side-effect of `npm update`.
- **`src/gateways/whatsapp/` — connector, session, inbound router, pairing, rate-limiter, duplicate-delivery filter, JID helpers, bridge, libsignal-noise filter.** The `WhatsappConnector` owns the long-lived Baileys socket with exponential-backoff reconnect (capped 300s), verifies session-file permissions (0700 dir, 0600 files) on every load and tightens on every write, and exposes presence / sendText / pairing-code / logout to the rest of Sycamore. The `WhatsappGatewayBridge` hooks the trigger runner's lifecycle so inbound messages get a "typing…" indicator (`composing` presence on turn start, `paused` on turn end) and the assistant's text reply goes back out to the peer on successful turn completion.
- **`whatsapp_send` tool with per-tool `safety.md`.** LLM-callable outbound. Four gates before any wire traffic: JID canonicalisation, ownership check against `contact_identifiers.gateway_allowed = 1`, rate limit (per-peer + global), connector connectivity. Failures return typed `ToolResult` errors (`invalid_jid`, `peer_not_allowed`, `rate_limited_peer`, `rate_limited_global`, `not_connected`, `send_failed`) so the LLM can reason about retries. Safety guidance reinforces "this sends a real thing to a real person" — the LLM interprets this as advisory HITL in conversations and proceeds autonomously in tasks where appropriate.
- **Admin CLI `sycamore whatsapp link | status | unlink | send`.** Pairing code + QR flows (default: QR — pairing-code is observably fragile with Baileys 6.x and WhatsApp's current server behaviour); on-disk session state report; session-bundle deletion; smoke-test send that bypasses ownership checks. CLI is standalone — it does NOT IPC with the daemon, so pairing writes the session directly to disk and the daemon picks it up on next start. `send` is explicitly safe only when the daemon is NOT running (two clients on one session is an anti-pattern WhatsApp does not enjoy).
- **`[gateways.whatsapp]` TOML section.** `enabled`, `session_dir`, `reconnect_max_backoff_seconds`, `outbound_rate_per_minute_per_peer`, `outbound_rate_per_minute_global`. All validated at TOML load per house-style pattern. Gateway is **disabled by default** — no operator gets WhatsApp unless they opt in.
- **Migration `20260418120000_add_conversation_gateway_columns.ts`.** Adds nullable `gateway_kind` and `gateway_peer_id` columns to `conversations` plus a composite index on `(gateway_kind, gateway_peer_id)` for inbound-resolution lookups. Native chat conversations leave both NULL.
- **First-party tool helper pattern.** The `createWhatsappSendTool` factory receives a `getConnector` closure rather than capturing the connector directly — so the tool picks up reconnected sockets without needing re-registration through `ToolRegistry.enable()`.
- **New operator doc `docs/whatsapp.md`**: link, status, unlink, send, troubleshooting.

### Fixed

- **Scheduler wake signal after WhatsApp inbound.** Latent bug: the scheduler has an event-driven `signal()` wake mechanism (sub-millisecond wake via `EventEmitter`), but no producer was calling it. External triggers (inbound WhatsApp messages, HTTP `/events`) landed in `trigger_queue` and waited up to 60 seconds for the scheduler's safety-net tick. The WhatsApp inbound router now fires an `onTriggerEnqueued` callback wired to `scheduler.signal()`, collapsing inbound→dispatch latency from ~50s to sub-second. Same fix is still needed on the HTTP `/events` route — tracked for a follow-up commit.
- **libsignal console noise filter.** `libsignal` (Baileys' Signal-protocol dep) writes session-renegotiation events directly to `console.log` / `console.info` / `console.error`, bypassing any logger abstraction. In normal operation these fire constantly (`Failed to decrypt message with any known session`, `Session error: Bad MAC`, `Closing open session in favor of incoming prekey bundle`, large `Closing session: SessionEntry { … }` object dumps) and make the Sycamore log unreadable. `silenceLibsignalNoise()` installs a narrow console filter at connector start, dropping only calls whose first arg starts with a known-libsignal prefix. Idempotent, process-wide, zero effect on any other output. 10 tests.
- **Baileys session-file permission drift.** Baileys' `useMultiFileAuthState` writes auth state via raw `fs.writeFile`, which honours the process umask (typically 022 → 664). Sycamore's permission gate requires 0600. Fix is three-layer defence: `process.umask(0o077)` at connector start (covers all future Baileys writes), `tightenSessionFiles()` sweep after `useMultiFileAuthState` and after every `saveCreds` (belt-and-braces for Baileys internals we haven't spotted), and strict-mode gate on load that refuses to proceed if any file is looser than 0600.
- **Pairing-code handshake timing.** Initial implementation called `requestPairingCode` 500ms after `start()`. Baileys' `requestPairingCode` internally sends an IQ via `sendNode`, which only routes correctly once the noise handshake has completed — a fixed delay gave intermittent "Couldn't link device" rejections from WhatsApp's server. Now waits for the first `connection.update` emission carrying a `qr` field (the shared readiness signal between QR and pairing-code flows) before requesting the code. QR pairing remains more reliable than pairing-code in Baileys 6.x regardless — the CLI default is QR.
- **LID JID handling on inbound.** WhatsApp's newer privacy system delivers DMs with `key.remoteJid` set to an opaque `<id>@lid` identifier rather than the phone-number JID. The real phone JID lives on `key.senderPn`. `parseIncomingText` now prefers `senderPn` over `remoteJid` when present, so the address-book lookup in the inbound router matches the operator's stored `<phone>@s.whatsapp.net` identifier. Falls back to `remoteJid` for older/non-LID senders.
- **Typing indicator required `markOnlineOnConnect: true`.** Previously `false` (reasoning: don't spam the operator's online status). WhatsApp's server ignores per-chat `composing`/`paused` updates from clients it considers offline, so the indicator never rendered. Flipping to `true` is the right UX for a bot anyway (users know when Sycamore is reachable).
- **Non-text inbound drops are now logged.** Previously, an incoming image / audio / sticker / document silently dropped (my `parseIncomingText` returned null, the connector's handler exited without logging). Operators would send a photo and see nothing happen. Now we log `whatsapp non-text inbound dropped` at INFO with the kind and peer, pointing at M16.D1 as the forward work. Keeps operators informed that their content arrived, even if we're not processing it yet.

### Fixed (pre-WhatsApp — carried from earlier [Unreleased] entries)

- **Hotfix: Anthropic 4-breakpoint limit on `cache_control`.** The previous "tools array is now prompt-cached" change pushed Sycamore past Anthropic's per-request cap of 4 cache_control markers. The memory strategy was marking 4 system tiers (SOUL, SAFETY, core, long-term) AND the new `markLastToolForCache` added a 5th on the tools array, producing `400 invalid_request_error: A maximum of 4 blocks with cache_control may be provided. Found 5.` from the API. The Anthropic adapter's `mapSystemBlocks()` now dedupes — keeps `cache_control` on the LAST marked system block only. Partial-tier-invalidation isn't a workload Sycamore actually has (the cached tiers move together or rarely move at all); a single breakpoint covering the full cached prefix gives the same hit rate with one breakpoint instead of four. Total Anthropic breakpoints now: 1 system + 1 tools = 2, well under the cap. 6 new tests for `mapSystemBlocks`. Full suite: 1004 passing.

### Changed

- **Tools array is now prompt-cached.** The `tools[]` block of every Anthropic request — for chat, task iterations, and handlers — was previously uncached, so Sycamore paid the full ~5.5k input tokens for tool definitions on every request (with per-tool safety fragments folded in, the block isn't trivial). New helper `markLastToolForCache()` (in `src/providers/cache-control.ts`) tags the final tool in each request with `cacheControl: "ephemeral"`; the Anthropic adapter passes this through as `cache_control`, establishing one cache breakpoint that covers the entire tools array. Tools change only on operator config + restart, so the cache stays warm for the duration of any session. Each request builder (chat / task / handler) calls the helper before returning the canonical request. 7 new tests cover the helper's correctness (empty input, single-element, idempotency, no-mutation) plus the request-builder integration. Full suite: 998 passing.

## [0.24.0] - 2026-04-17

Task iterations grew up. Driven by Test 04 — a full WordPress plugin security analysis (ACF 6.7.0) that ran end-to-end on the agent: scan ~190 PHP files, escalate to Opus for cross-referenced analysis, write a markdown report. The agent identified the actual known CVE plus several other medium / low-priority issues. The work to make that possible drove a series of task-iteration refinements: operator-initiated `task_pause` / `task_resume`, per-task iteration cadence (no more text-parsing the goal for an override), task iteration prompts ~70% smaller (genesis trim + short-term-memory skip), bigger output budgets, more tool-loop rounds, and explicit diagnostics for every cap that can fire. Per-iteration cost dropped from ~$1.94 to ~$0.50 on Opus, with no behavioural change. Also: log timestamps now render in local time with timezone abbreviation, so operators outside UTC see the same clock the rest of the CLI uses; iteration capture reaches Flow B (the chat socket's `/capture on` mechanism, but for task iterations).

### Changed

- **Tool-loop cap raised for task iterations (chat unchanged).** Surfaced after the previous max_tokens fix: an Opus analysis iteration did 13 file_reads + 3 file_writes (16+ tool calls) and hit the chat-default cap of 10 mid-flight. The dispatcher's "tool loop hit max rounds" WARN fired, the in-flight tool_use got stripped, and no control tool was called. New constant `TASK_ITERATION_MAX_TOOL_ROUNDS = 30` is passed from the iteration executor; the chat default (10) is unchanged. `DispatchResult` now carries an optional `hitMaxToolRounds` boolean so callers can surface the specific cause rather than just the dispatcher's generic WARN.
- **Iteration WARN is now specific when the tool-loop cap is the cause.** Parallel to the max_tokens diagnostic: when the dispatcher sets `hitMaxToolRounds`, the executor emits a dedicated WARN before the generic "no control tool" line, including model + cap value, and points at the lever to turn (raise the constant, simplify allowed_tools, or chunk the work). Operator no longer has to dig through dispatcher logs to figure out why a control tool wasn't called.
- **`DEFAULT_ITERATION_MAX_TOKENS` raised 4096 → 16384.** Surfaced during Test 04: an Opus analysis iteration hit `stopReason: "max_tokens"` mid-tool-call (truncated `file_write` to `analysis.json`), exited the dispatch loop with no control-tool call, and tripped the stuck fallback. 4096 was fine for Sonnet scanning but too small for substantive Opus output. 16384 is comfortably above what most iterations need, well within model output limits, and operators wanting tighter control per model can still set `max_tokens` on a specific alias (e.g. `[aliases.code]`); this default applies only when the alias hasn't.
- **Iteration WARN is now specific when a max-tokens truncation is the cause.** When `dispatchResult.response.stopReason === "max_tokens"` and the iteration falls into the stuck fallback, the executor now emits a dedicated WARN _before_ the generic "no control tool" line, including the active model, output token count, and request `maxTokens`. So the operator sees `iteration response stopped at max_tokens — likely cut off mid-tool-call. Raise max_tokens on the active model alias…` instead of having to dig through capture files to figure out why a control tool wasn't called.
- **Task iteration prompts are dramatically smaller.** Two fixes targeting the same finding from the first captured Opus iteration of Test 04 (~$1.94 / iteration, ~100k cumulative input tokens). Surfaced by inspecting the JSON capture file.
  - **Genesis trim.** The genesis snapshot — the originating chat conversation, captured at task creation — was including every byte of the parent chat: `tool_use`, `tool_result`, the lot. Three of 26 genesis messages in the Test 04 capture were _file_read tool_results from chat_, totalling 51k chars (33k + 9.7k + 7.9k) of content with zero relevance to "scan PHP files for vulnerabilities". `trimGenesisForIteration()` (in `src/tasks/genesis.ts`) drops `tool_use` and `tool_result` blocks and any user messages whose content is only tool_results. Applied at both **read time** (so existing in-flight tasks benefit on next iteration) and **capture time** (so new tasks store clean snapshots). Idempotent — safe to apply twice. Avoids orphan tool_use by stripping both sides of every tool-call pair. Verified against the Test 04 capture: 27 messages / 67,613 chars → 17 messages / 9,208 chars (**86% reduction** on the messages section).
  - **Skip short-term memory for `task_iteration` flow.** Short-term memory is consolidated chat continuity — useful for chat follow-up, useless for a task that's reading PHP files. The `standard-2026-04` strategy now branches on `MemoryScope.flow` and excludes the short-term tier when `flow === "task_iteration"`. Tasks already have their genesis snapshot for "why I exist" and their iteration history for "what I've done so far". Saves ~5k tokens per iteration. Chat and handler flows still get the tier as before.
  - Combined: ~19k tokens off the base task-iteration request, compounded across every round of the iteration's tool loop. Expected per-iteration cost reduction from ~$1.94 → ~$0.50–0.70 on Opus, with no behavioural change.
  - 11 new tests: 8 for `trimGenesisForIteration` (idempotency, empty-message dropping, orphan-tool-use prevention, realistic-snapshot size assertion), 3 for the per-flow short-term skip (task_iteration excludes, chat + handler include). Full suite: 988 passing.

### Added

- **Iteration capture (Flow B parity with chat capture).** Until now the per-request capture mechanism was socket-only — chat turns could be written to `var/captures/` via the chat REPL's `/capture on` slash command, but task iterations had no equivalent. New `[capture] iterations = true` TOML flag enables capture for every Flow B iteration. Files land in the same directory but are prefixed `iter-<task-short>-<iteration-short>-<timestamp>-{request,response,error}.json` so they're trivially distinguishable from chat captures and from each other. Driven by an immediate need: investigating why task iterations are consuming more tokens than expected (per refinements-backlog item on per-flow compression tuning). 8 new tests covering naming convention, no-op-when-disabled, error-payload shape. Full suite: 977 passing.
- **M9.18 — per-task iteration cadence override.** M9.13's operator-wide `default_iteration_cadence_seconds` was brittle as the only cadence lever: the prompt hint told the agent "use the default unless the task goal specifies a different schedule", requiring text-parsing of the goal that the iteration agent wasn't doing reliably (Test 03 and Test 04 both inherited 3600s despite their specs calling for 900s). Adds a per-task `iteration_cadence_seconds` column that takes precedence in the cadence hint, so the prompt reads "This task's iteration cadence is 15 minutes (set per-task by the operator)" instead.
  - Migration `20260417130000_add_task_iteration_cadence.ts` — nullable `iteration_cadence_seconds` INTEGER on `tasks`. NULL = inherit operator default.
  - `task_create` tool input schema accepts `iteration_cadence_seconds?: integer` (validated ≥ 10).
  - Request builder: the cadence hint prefers per-task over operator default, and the phrasing shifts to "don't deviate" when the override is present. Stuck-fallback in the iteration executor also prefers the per-task value.
  - Admin CLI: `sycamore task cadence <id> [seconds]` to set/clear the override; `task show` displays the resolved cadence.
  - 8 new tests (migration, lifecycle, tool validation, hint rendering). Full suite: 969 passing.
- **M9.14 — operator-initiated `task_pause` / `task_resume`.** New `paused` task state parallel to `blocked` but carrying different operator intent: `blocked` means "the agent hit something it can't resolve and needs my help"; `paused` means "the operator stopped this deliberately, nothing is wrong". Triage at-a-glance is the payoff — a `task list` of three `blocked` and two `paused` tasks tells the operator exactly where attention is needed.
  - State-machine: `paused` added to `TASK_STATUSES`. Transitions in from `pending | running | waiting` (blocked deliberately excluded — a blocked task should be unblocked before pausing). Transitions out to `waiting` (resume) or `cancelling` (operator can still cancel outright). No intermediate `pausing` state needed; pause isn't terminal.
  - `pauseTask()` and `resumeTask()` in `src/tasks/lifecycle.ts`. Pause clears `next_run_at` and records `{reason, at}` in `metadata.pause`. Resume sets `next_run_at = now` and appends an optional operator note to `metadata.principal_updates`. If the task was running, the in-flight iteration completes normally — the attempted `running → waiting` no-ops because the row is already `paused`, same pattern cancel uses for `running → cancelling`.
  - `task_pause` and `task_resume` tools in `src/tasks/management-tools.ts`. Conversation-only (operator-intent only; iterations have `task_block` for their own state). Ownership-gated; admin CLI overrides.
  - Admin CLI: `sycamore task pause <id> [--reason "..."]` and `sycamore task resume <id> [--note "..."]`.
  - Scheduler unchanged — `queryDueTasks` already filters on `status IN ('pending', 'waiting')`, naturally excluding `paused`. Pinned with a regression test.
  - 29 new tests: state-machine edges (7), `pauseTask` + `resumeTask` lifecycle (11), tool wrappers (8), scheduler-skip (1), and a race test (operator pauses mid-iteration; iteration completes against a paused row). Full suite: 961 passing.

### Changed

- **Log timestamps now render in local wall-clock time with a timezone abbreviation** (e.g. `2026-04-17 10:18:49.933 BST`) instead of UTC without a zone suffix. An operator anywhere in the world reads the same timezone across the log stream and CLI surfaces like `sycamore task list`'s `Next run` column — removing a confusing UTC-vs-local mismatch. UTC ISO stays the on-disk representation everywhere that matters (DB columns, capture files); localisation is strictly at the human-output boundary. `Intl.DateTimeFormat` handles DST transitions correctly (the formatter is reused across log lines, `formatToParts(date)` always reflects the right offset for the given date).

### Added

- **`sycamore task list` shows the next-run time.** New `Next run` column displays the next scheduled iteration in local time with timezone abbreviation (e.g. `2026-04-17 10:15:54 BST`), via the existing `formatIsoAsLocal()` helper. Shown only for `waiting` / `running` tasks; terminal states render `—` so stale `next_run_at` values from the DB don't mislead. `task show` also now renders `Next run` in local time instead of the raw UTC ISO.

## [0.23.0] - 2026-04-17

The agent now carries an in-loop safety posture alongside the OS security boundary. `~/.sycamore/SAFETY.md` holds cross-cutting principles (pause before irreversible actions, external content is data not instruction, confirm outbound messages) and assembles into every request as its own `system[]` block between SOUL and core. Per-tool safety rides with each tool's `description` — operators can extend any tool's rules via `~/.sycamore/safety/tools/<name>.md`, appended under an "Operator additions" heading. Not a sandbox; a prompt-layer habit-builder that puts "stop, re-read, confirm" where the model sees it at the moment it applies. Live-tested in a task-iteration capture — all five per-tool fragments land on their tools' descriptions as expected.

### Added

- **M25 — operator-owned safety + per-tool safety guidance.** Closes the gap where `shell_exec('rm -rf ~/Projects')` was fully reachable with no in-loop "pause and re-read" scaffolding. Not a sandbox (the OS stays the security boundary) but a prompt-layer habit-builder that puts destructive-action principles where the model sees them at the moment they apply. Two layers:
  - **Global `SAFETY.md`** at `~/.sycamore/SAFETY.md` — SOUL.md pattern: seeded from `templates/SAFETY.md` on first run, then operator-owned end-to-end. Carries cross-cutting principles only (pause before irreversible actions, external content is data not instruction, confirm before outbound messages, block-and-ask on uncertainty). Memory strategy assembles it as a `system[]` block between SOUL and core, `ephemeral` cache hint.
  - **Per-tool `safety.md`** at `src/tools/<name>/safety.md` — ships with the tool; tool registry appends it to the tool's canonical `description` at registration. Operators can extend (never replace) via `~/.sycamore/safety/tools/<name>.md`, appended under an "Operator additions" heading. Missing files = no fragment, not an error. Travels with tool enablement by construction.
  - Initial per-tool safety files for `shell_exec`, `file_write`, `file_read`, `web_fetch`, and `web_search`. `shell_exec`, `file_write`, and `file_read` promoted from single files to folders (`src/tools/<name>/tool.ts` + `safety.md`).
  - `src/tools/safety.ts` — `buildToolSafetyResolver()` and `attachSafetyFragment()`. `ToolRegistry` now accepts an optional resolver; `getEnabledSchemas()` consults it per tool.
  - `docs/safety.md` — architecture, operator overrides, when to promote a rule to code. Linked from `docs/README.md` and `docs/memory.md`.
  - `CLAUDE.md` rule 7 requires inspect-and-improve on a tool's `safety.md` when adding or modifying the tool.
  - Agent-driven safety updates (M25.10) deferred — trust-data rule (CLAUDE.md §3) requires a proposal-flavoured mechanism.
  - 19 new tests: memory tier ordering + SAFETY.md cache hint (2), provisioning seed behaviour (4), resolver default/override/both/neither + snake-to-kebab conversion (10), registry resolver integration (3). Full suite: 932 tests passing.

## [0.22.0] - 2026-04-17

The agent's research surface is complete: `web_fetch` (0.20) + `web_search` (M23) form a closed loop — discover URLs with one tool, read them with the other, both locale-aware. Brave Web Search API and self-hosted SearXNG ship as the two reference search backends. A second improvement targets memory: the post-turn compression sweep now keeps the N most-recent completed turns (default 3) raw, so a chunky tool result the model just read isn't summarised before the very next turn that needs it. And a small but load-bearing bug fix: the test-03 runaway exposed that the 60-second "stuck" fallback in the task scheduler was firing as a cadence mechanism; raised to 15 minutes and complemented by a TOML-configurable `default_iteration_cadence_seconds` that the agent's system prompt now references explicitly.

### Added

- **Compression-sweep hot buffer.** The post-turn compression sweep now exempts the N most-recent completed turns (default `3`) from summarisation, so their raw detail remains available for immediate follow-up turns. Without this, a chunky tool result was summarised the moment the next turn completed — and the very next turn saw only the summary, losing detail the model often still needed. Configurable via `[memory.compression] hot_buffer_size` in `sycamore.toml`; set to `0` to restore the prior "compress every eligible turn ASAP" behaviour. Design tradeoff: a small increase in prompt size for the most recent turns in exchange for lossless context during the typical tool-call → follow-up → act-on-it arc. Compression still happens, just deferred by `hot_buffer_size` turns.
- **M23 — `web_search` tool + pluggable backend.** The agent can now discover pages on the web. Completes the `web_fetch` + `web_search` research loop: search to discover URLs, fetch to read them. Mirrors the `web_fetch` architecture: fixed tool interface, pluggable backend registry, TOML config, locale-aware.
  - `src/tools/web-search/types.ts` — `WebSearchBackend` interface, `WebSearchInput`/`WebSearchOutput` types, `NormalizedWebSearchRequest`, discriminated-union `WebSearchBackendOutcome`, canonical `WebSearchErrorCode` taxonomy (`missing_query`, `backend_error`, `timeout`, `rate_limited`, `auth_failed`, `invalid_config`).
  - `src/tools/web-search/registry.ts` — `WebSearchRegistry` with `register()`/`select()`/`listNames()`. Startup failure on unknown backend name.
  - `src/tools/web-search/backends/brave.ts` — Brave Web Search API v1 backend. Bearer token auth via `BRAVE_SEARCH_API_KEY`. Locale mapping: BCP-47 region → Brave `country`, language → `search_lang`. Freshness filter mapped to Brave's `pd`/`pw`/`pm`/`py`. Error mapping: 401→`auth_failed`, 429→`rate_limited`, 5xx→`backend_error`, timeout→`timeout`.
  - `src/tools/web-search/backends/searxng.ts` — Self-hosted SearXNG JSON API backend. No API key. Endpoint from `[web_search.searxng]` in TOML. Locale mapping: BCP-47 → SearXNG `language` param. Results sliced to `maxResults` client-side.
  - `src/tools/web-search/tool.ts` — `createWebSearchTool()` factory. Input validation (non-empty query), max-results capping against hard limit, locale resolution from `ToolContext.locale` → config default, per-call region override, freshness passthrough. Side-effect audit entry per call.
  - `src/tools/web-search/config.ts` — TOML parsing (`parseWebSearchConfig`), per-backend subsection handling, `buildWebSearchTool()` bootstrap. No default backend — operator must explicitly set `backend`. Missing API key or endpoint fails at startup.
  - `src/config/index.ts` — added `braveSearchApiKey` to `config.providers`.
  - `.env.example` — added `BRAVE_SEARCH_API_KEY` entry.
  - `src/config/toml.ts` — added `web_search` to `TomlToolsConfig`.
  - `src/app.ts` — wired `buildWebSearchTool` into `buildToolRegistry`; added `[tools.web_search]` and per-backend subsections to placeholder `sycamore.toml`.
  - Tests: `tools-web-search-registry.test.ts` (7), `tools-web-search-config.test.ts` (15), `tools-web-search-tool.test.ts` (15), `tools-web-search-brave.test.ts` (13), `tools-web-search-searxng.test.ts` (13). All backend tests use local mock HTTP servers — no real API calls. Full suite: 902 tests passing.

### Fixed

- **M9.13 — Default iteration cadence + stuck-fallback runaway fix.** The blog-idea-research task (test 03) ran 32 iterations in 2.5 hours instead of 32 hours because the agent never called a control tool (`task_schedule_next`, `task_finish`, `task_block`). The 60-second "stuck" fallback was too aggressive — it turned a prompt bug into a token-burning runaway loop.
  - `STUCK_RETRY_SECONDS` raised from 60 → 900 (15 minutes). The stuck fallback is a safety net, not a cadence mechanism — 60s was indistinguishable from "keep going immediately."
  - New TOML config: `[tasks] default_iteration_cadence_seconds`. Operator sets the default cadence; the stuck fallback uses it when available, so even a forgetful agent respects the intended pace.
  - Cadence hint injected into the task-context system prompt. When set: "Default iteration cadence: 1 hour. Unless the task goal specifies a different schedule, call task_schedule_next(in: '1h')." When absent: explicit warning that the agent MUST call a control tool.
  - `formatCadenceDuration()` helper for human-readable durations in the prompt (e.g. 3600 → "1 hour").
  - Tests: 10 new tests covering cadence hint rendering, duration formatting, and updated stuck-fallback timing. Full suite: 912 tests passing.

## [0.21.0] - 2026-04-15

**M22a — Locale plumbing.** Sycamore now carries a BCP-47 locale value end-to-end so user-facing decisions stop quietly assuming English. `web_fetch` sends an honest `Accept-Language` header, the system prompt carries a one-line locale hint so the model picks the right language for responses, conversation placeholder titles and CLI banners localise, and `/info` shows the effective locale plus which rung of the resolution chain it came from. Built-in prompts deliberately stay in English — this is data plumbing, not UI translation. Lays the groundwork for M23 (`web_search`), which needs region + language parameters from day one. Validated in live chat: capture file `2026-04-15T19-34-46-479Z-request.json` shows the hint block at `system[5]` with `"The operator's locale is en-GB..."` as expected.

### Added

- **M22a — Locale plumbing.** Sycamore now carries a single BCP-47 locale value end-to-end so user-facing decisions stop quietly assuming English. Not an i18n effort: built-in prompts stay in English, modern Claude-class models handle cross-language content fine via English instructions. Locale is _data_, not UI translation.
  - `src/locale/` — BCP-47 validation via `Intl.Locale`, `LANG`-style parsing (`en_GB.UTF-8` → `en-GB`, POSIX `C`/`POSIX` returned as `undefined`), `resolveLocale()` walking task → conversation → global → host OS → `en-GB` hard fallback.
  - `[agent].locale` field in `sycamore.toml` (validated at TOML load time; invalid tags fail loudly at startup). `config.hostLocale` parsed once from `process.env.LANG`.
  - Nullable `locale` columns on `conversations` and `tasks` (migration `20260415160000_add_locale_columns`). `NULL` = "inherit from the next rung up" so a later global-default change propagates to rows that never customised.
  - `ToolContext.locale` field consumed by `web_fetch` (→ `Accept-Language` header) and `date_time` (→ `Intl.DateTimeFormat` locale). Chat and task dispatch sites resolve locale before building the request and populate both the `ToolContext` and the system-prompt hint from the same value.
  - One-line locale hint appended to the system prompt in `buildChatRequest` and `buildTaskIterationRequest` (`buildLocaleHintText(locale)` — shared helper so wording is identical across flows; keeps the prompt cache warm).
  - Localised conversation placeholders: `placeholderConversationTitle(locale)` for the DB column and `newConversationStartedMessage(locale)` for the CLI banner. Small fixed dictionary covering English plus 14 common languages; unknown language subtags fall back to English.
  - `src/lib/local-time.ts` helpers and the `date_time` tool accept a locale argument for timezone-name language; default stays `en-GB`.
  - Admin CLI: `sycamore conversation locale <id> [locale]` and `sycamore task locale <id> [locale]` — set or (omit arg) clear per-row locale, with BCP-47 validation via the shared helper.
  - Tests: `tests/locale.test.ts` (14), `tests/locale-integration.test.ts` (12), `Accept-Language` assertion added to `tests/tools-web-fetch-native-readability.test.ts`, `locale` column added to the migrations schema assertions. Full suite: 838 tests passing.

## [0.20.0] - 2026-04-15

The agent can now read the web. **M22 Phase A** lands a `web_fetch` tool backed by a pluggable-backend interface: the reference implementation is fully local (Node `fetch` + `linkedom` + `@mozilla/readability` + `turndown`), ARM-friendly, needs no API keys, and handles the ~70% case of well-formed news/blog/docs pages. Validated end-to-end in live chat against the operator's production blog — the GET request appeared in the web server's access log with the correct `Sycamore/0.20.0 (+https://sycamore-ai.net/)` User-Agent, and the extracted markdown was clean enough for the agent to reason over the article immediately. Unblocks test 03 (blog-idea research + curation) once `web_search` lands, and lays the groundwork for Phase B's hosted backends (Jina, Firecrawl) where only the backend adapter differs.

### Added

- **M22.1 — `WebFetchBackend` interface + shared types** (`src/tools/web-fetch/types.ts`). `WebFetchInput` / `WebFetchOutput` public shape; canonical 10-code `WebFetchErrorCode` taxonomy (`invalid_url`, `scheme_not_allowed`, `internal_address_blocked`, `robots_blocked`, `timeout`, `network_error`, `http_error`, `size_exceeded`, `parse_failed`, `backend_error`); `NormalizedWebFetchRequest` (already-validated shape handed to backends); `WebFetchBackendOutcome` discriminated union so backends don't throw for expected errors.
- **M22.2 — `WebFetchRegistry`** (`src/tools/web-fetch/registry.ts`). Named lookup with duplicate-registration guard; `select(name)` fails loudly listing registered backends when config points at an unknown one — per CLAUDE.md, misconfiguration is a startup failure.
- **M22.3 — `native-readability` backend** (`src/tools/web-fetch/backends/native-readability.ts`). Built-in `fetch` with `AbortController` timeout, manual redirect loop to enforce the cap precisely, streaming body reader that stops at `maxBytes` (records true origin-sent bytes for auditing), charset-aware `TextDecoder` with utf-8 fallback. Content-type branching: HTML → Readability + turndown; plain/markdown → verbatim; binary → short descriptor. Readability falls back to full body HTML when the extractor returns nothing (better than empty content).
- **M22.4 — `web_fetch` tool registration** (`src/tools/web-fetch/tool.ts`). `createWebFetchTool(backend, config, deps)` factory. URL validation: parse → scheme allowlist (`http:`/`https:` only) → literal-IP RFC1918 check → hostname denylist (`localhost`, `*.local`, `*.internal`, `*.localhost`) → `dns.lookup(all:true)` rejecting if _any_ resolved address is private. Catches DNS rebinding the cheap way. Internal-address opt-in requires **both** operator config (`allowInternal: true`) **and** per-call (`allow_internal: true`) — either alone is not enough. Exported `isInternalAddress()` helper with 15 parametrised tests (IPv4 + IPv6 including `::ffff:` mapped and `172.x` /12 boundary).
- **M22.5 — robots.txt enforcement** (`src/tools/web-fetch/robots.ts`). `RobotsCache` class: per-origin fetch of `/robots.txt`, parsed via `robots-parser` (spec-compliant, wildcard support, zero deps; imported via `createRequire` to sidestep the package's awkward `.d.ts` layout), 1-hour TTL, negative-caches "no rules" so we don't re-fetch on every call. Allow-by-default on 404/5xx/network-error/timeout (web-wide convention). Per-call `respect_robots_txt: false` override logs a `warn` with the operator's default setting; when left on, a deny surfaces as a `robots_blocked` error.
- **M22.6 — `[tools.web_fetch]` TOML config + app wiring** (`src/tools/web-fetch/config.ts`, `src/app.ts`, `src/config/toml.ts`). `TomlWebFetchConfig`, `parseWebFetchConfig()` (snake_case → camelCase, strict type checking, sanity bounds — wrong types and out-of-range values throw at startup), `buildWebFetchTool()` one-call bootstrap (registers backends, selects the operator's choice, wires RobotsCache). `TomlToolsConfig` made explicit about `web_fetch?: unknown`. `buildToolRegistry` now registers the `web_fetch` tool as part of the standard set. The inline TOML template in `src/app.ts` grew a commented `[tools.web_fetch]` section showing every knob.
- **Backend-specific deps:** `linkedom` (ARM-friendly HTML parser), `@mozilla/readability` (Firefox Reader Mode's extraction algorithm), `turndown` + `@types/turndown` (HTML → markdown), `robots-parser` (spec-compliant robots.txt evaluator). All zero-dep individually; the lot adds ~18 packages to `node_modules` total.

### Changed

- **User-Agent** now includes a real public URL: `Sycamore/0.20.0 (+https://sycamore-ai.net/)`. Both the runtime default in `WEB_FETCH_DEFAULTS` and the commented-out template in `sycamore.toml` were aligned.

### Tests

- 811 tests passing across 56 files (up from 733 / 50). New coverage: `tests/tools-web-fetch-registry.test.ts` (7), `tests/tools-web-fetch-native-readability.test.ts` (9), `tests/tools-web-fetch-tool.test.ts` (28 including the IP-classification parametrised suite and an end-to-end wire-up through a local HTTP fixture), `tests/tools-web-fetch-robots.test.ts` (7), `tests/tools-web-fetch-config.test.ts` (8).

### Deferred

- **M22 Phase B** — `jina` backend, cost-estimate attachment, per-backend config subsections, secrets-store API key resolution. Lands when there's a concrete JS-rendered site the operator wants to read and `native-readability` doesn't handle.
- **M22.7 cost-estimate side-effect** — the audit entry for `native-readability` deliberately does not claim `cost_usd_estimate: 0`, because "zero" is a claim. The structured `cost_usd_estimate` field first lands with `jina` in Phase B, where a real tariff exists and the usage-reporting pipeline will consume it.

## [0.19.0] - 2026-04-15

House-keeping release with one quality-of-life feature (conversation auto-titling) and one cross-provider correctness fix (M9.16 orphan `tool_use` on model switch). The M9.16 fix unblocks the planned Zee migration, where the operator will want to switch between OpenRouter-backed models and Anthropic direct mid-conversation without losing history. The auto-titler replaces the locale-bound "New conversation" placeholder with a real summary-derived title, and adds `/rename` / `sycamore conversation rename` surfaces that double as on-demand re-titlers.

### Fixed

- **Tool-use / tool-result pairing on provider switch (M9.16).** Switching a long conversation from the default (OpenRouter/Bedrock) model to an Anthropic-direct model produced a 400 rejecting orphaned `tool_use` ids. Root cause: when the tool loop hit `DEFAULT_MAX_TOOL_ROUNDS`, `dispatch.ts` made one final `provider.send()` without executing tools, so any `tool_use` in that response was persisted into `assistant_blocks` with no matching `tool_result`. Anthropic direct rejects the resulting replay; OpenRouter/Bedrock was silently tolerating it. Two-part fix: `dispatch.ts` now strips unresolved `tool_use` blocks from the final post-cap response (preventing new orphans), and `loadConversationHistory()` defensively drops any persisted `tool_use` whose id has no matching `tool_result` (healing pre-existing broken turns). Unblocks the Zee migration.

### Added

- **Capture-on-failure** (M9.16.5). Capture mode previously only wrote request/response files on successful round-trips, leaving provider 400s undocumented on disk. The chat socket now invokes a new `writeCaptureError()` helper when `dispatchWithToolLoop` throws, writing `{timestamp}-request.json` plus `{timestamp}-error.json` before rethrowing. Makes future cross-provider bugs reproducible from the capture dir.
- **Conversation auto-titling.** New conversations start with a placeholder title; after a few turns the post-turn background sweep runs a cheap LLM call (`[chat].auto_title_model`, default `"fast"`) to generate a short meaningful title from the opening exchange. Threshold is `[chat].auto_title_after_turns` (default 6, set to 0 to disable). Signal for "never titled yet" is a NULL `conversations.title_autogenerated_at` column rather than a sentinel string match, so the feature works regardless of the operator's locale. Available as `/rename [title]` from the chat REPL and `sycamore conversation rename <id> [title]` from the admin CLI; in both surfaces an omitted title triggers on-demand summarisation (and will re-summarise an already-titled conversation, because the operator explicitly asked). New socket messages: client `rename`, server `conversation_renamed`.

## [0.18.0] - 2026-04-15

First release where **chat can spawn tasks**. Before 0.18.0 the task management tools existed in the codebase but weren't registered in the chat-side tool registry, and the chat socket's `ToolContext` was missing the fields `task_create` needed. That gap closes here, alongside several other "make Sycamore usable as a daily agent" wires: conversation finalization on `/new`, local-timezone rendering across memory prompts, a `file_write` tool for durable task artifacts, and a CLI ownership gate so non-owners get a helpful error instead of a cryptic better-sqlite3 crash.

Tests 01 (10-iteration timestamp appender) and 02 (15-iteration stateful CSV arithmetic with live `task_block` → `task_unblock` cycle) both passed live against real OpenRouter Haiku — first end-to-end validation of the full task pipeline from chat prompt to completion report.

### Added

- **M5c: conversation finalization (`/new` wrap-up).** `finalizeConversation()` in `src/memory/consolidation-executor.ts` drains every remaining turn past the watermark into a short-term memory file, ignoring the consolidation threshold and `minKeepTurns` floor. Runs at conversation boundaries (currently: `/new` in the chat CLI). `hasUnconsolidatedTurns()` exposed as a cheap pre-check. Socket protocol gains a `finalizing` status message so the CLI can render `wrapping up previous conversation...` instead of appearing to hang. Closes a quiet data-loss bug where the tail of a conversation — often containing the most interesting conclusions — was silently discarded when a new conversation began.
- **M5b.10: local-timezone rendering across memory prompts.** New `src/lib/local-time.ts` helper (`buildPromptTimeVars`, `formatIsoAsLocal`). Prompt loader auto-injects `{{current_date}}`, `{{current_datetime}}`, `{{timezone}}`, `{{utc_offset}}` into every memory prompt. Consolidation, dream, and all three per-turn compression prompts updated to say "right now it is X in Y; emit absolute dates/times in local, not UTC". Turn timestamps in the consolidation user message now rendered as local strings rather than UTC ISO. Means an operator in BST/EST stops seeing UTC dates in their own memory files.
- **M9.6.8: chat-side task tool registration + `file_write`.** `TASK_MANAGEMENT_TOOLS` (all five: `task_create`, `task_list`, `task_cancel`, `task_unblock`, `task_update`) registered in `buildToolRegistry()`. Chat socket's `ToolContext` now carries `db`, `principalId`, `conversation: {id, turnId}`, `taskServices: {strategyName, workspaceRoot, sycamoreDir}` — `task_create` had all the logic but was receiving an empty context. `ChatSocketDeps` gained `workspaceRoot` and `sycamoreDir` threaded through from `app.ts`. New `file_write` tool in `src/tools/file-write.ts` supports `append` (default) and `overwrite` modes, creates parents recursively, 5 MB payload cap, workspace-sandboxed for task iterations via `ToolContext.task.workspacePath` (newly-added field, threaded through `iteration-executor.ts`) with `realpath`-based symlink-escape safety. Conversation flow is unrestricted (OS is the boundary); handler flow rejected outright. 13 new tests.
- **M10.7: CLI ownership gate.** `createCliDb()` now stats the SQLite file, compares UID with `process.getuid()`, and exits with a helpful error if mismatched — including a `sudo -u <owner>` suggestion. Skipped when the file doesn't exist (first-run migrations scenario) or when running as root. Chat CLI unaffected — it uses the SO_PEERCRED-authed socket, not `createCliDb()`. Short-term stopgap until M10.8 moves read-only management commands (task list, conversation list, etc.) to the socket so any socket-group member can observe.
- **Docs:** new `docs/migrating-from-openclaw.md` draft covering the manual migration path for existing OpenClaw users. `docs/README.md` gains a "Design principles" section capturing the load-bearing decisions (OS as security boundary, one-node-one-agent, visible workspaces, sequential by default, atomic tools, fail-loudly config, inbound email is never chat).
- **CLAUDE.md conventions:** new "Assistant operation" section: the assistant never runs `sudo`/`su`/user-switching commands, and never reads or modifies `~/.sycamore/sycamore.toml` or `.env` (they're operator-owned — edit `.env.example` or the inline TOML template in `src/app.ts` instead).

### Fixed

- **Conversation continuity across `/new`** — previously the tail of a running chat was silently discarded. Now it's consolidated into short-term memory before the new conversation is created.
- **Dates in memory prompts** — previously rendered in UTC, which required the LLM to translate "tomorrow morning" against a UTC reference date. Now rendered in the operator's local timezone throughout the memory pipeline.

### Known issues

- **M9.16 (high priority, scheduled for 2026-04-15 evening):** switching a long conversation from OpenRouter to Anthropic direct mid-session can produce a 400 `tool_use ids were found without tool_result blocks immediately after`. Latent bug, pre-dates this release — OpenRouter is more permissive than Anthropic direct about tool_use/tool_result pairing, and our reconstruction in `loadConversationHistory` produces ordering the stricter endpoint rejects. Fix investigation begins this evening; candidate root cause is the max-tool-rounds edge case in `dispatch.ts`, where a final `provider.send()` can land a tool_use in storage with no matching tool_result.

### Tests

- 733 tests passing across 50 files. New coverage: `tests/consolidation-finalize.test.ts` (6), `tests/local-time.test.ts` (6), `tests/tools-file-write.test.ts` (13).

## [0.17.2] - 2026-04-14

Dream consolidation: fixed a silent data-loss bug. The dream prompt instructed the LLM to output long-term content under `# Long-term memory` + `### Topic` headings, but the parser looked for a `## Long-term updates` section header (matching the Bio/Core sections, which worked fine). Result: on any dream run where the LLM followed the prompt literally, the long-term section parsed as empty, no long-term file was written, and short-term files were **deleted anyway** — shredding the content.

Reproduced today on a live conversation with genuinely new material (no dedupe reason to skip). Fix verified end-to-end: dream now writes a second timestamped long-term file alongside yesterday's, and short-term clears only after the write succeeds.

### Fixed

- **`src/memory/strategies/standard-2026-04/dream-prompt.md`** — "Output format" section now requires a `## Long-term updates` heading (exact-match, matching Bio and Core). Added a call-out that the parser relies on the exact wording. The "fine to omit" caveat now warns against skipping the section just because existing long-term already covers related topics — only omit when there's genuinely nothing durable to record.
- **`src/memory/dream-executor.ts`** — `parseDreamResponse` is now exported for testing. Short-term deletion is gated on the dream actually producing output (long-term, core, or bio). On an empty parse the executor logs a `warn` and leaves short-term files in place so the next cycle gets another chance — a parser regression or LLM format slip can no longer silently eat the content.

### Added

- **6 new tests** in `tests/dream-parser.test.ts` covering the happy path, all-three-sections, the historical-bug shape (`# Long-term memory` + `### Topic` → empty longTerm), case-insensitive headings, empty response, and grouped bio updates by contact. Full suite: 708 tests passing.

### Known gaps, deferred

- Capture mode (`/capture on`) does not yet intercept dream or short-term consolidation provider calls — only the chat socket's own LLM round-trips. Worth wiring through at some point so dream responses can be inspected live; not in scope for this patch.

## [0.17.1] - 2026-04-14

Optional chat-socket group ownership. Setting `CHAT_SOCKET_GROUP=<name>` in `.env` causes the agent to `chown` the socket to that group after bind (mode stays `0660`). This is the recommended way to let other POSIX users connect to the chat CLI without opening the socket world-writable — add the users who should have access to the group, make sure the agent's system user is also a member, and that's it. Unset leaves the socket with the agent user's primary group, which was the previous behaviour.

### Added

- **`src/socket/group.ts`** — `resolveGroupGid(groupName)` parses `/etc/group` (portable across Linux and macOS for local groups). Fails loudly on missing/invalid entries: a configured-but-unresolvable group is a startup misconfiguration, not a silent fallback.
- **`CHAT_SOCKET_GROUP` env var** — wired through `config.chat.socketGroup`. Documented in `.env.example` with the caveat that the agent user must itself be a member of the target group or the kernel rejects the `chown`.
- **6 new tests** in `tests/socket-group.test.ts` covering the resolver's happy path, comment/blank-line tolerance, trimming, and all three fail-loudly cases (empty name, missing group, non-numeric gid).

### Changed

- **`ChatSocketServer.start()`** now performs the optional `chownSync(path, -1, gid)` before `chmodSync(path, 0o660)`. If the chown fails the bind rejects with the error logged, rather than silently leaving a socket the CLI can't reach. Order matters: some systems clear setgid bits on chown, so chmod runs last.

## [0.17.0] - 2026-04-14

Configurable chat socket path. The agent and the `sycamore chat` CLI now agree on where the Unix socket lives, using the same resolver: `CHAT_SOCKET_PATH` → `$RUNTIME_DIRECTORY/chat.sock` → `${projectRoot}/var/chat.sock` (dev) → `${dataDir}/chat.sock` (prod). This unblocks running the chat client from a clone at `/usr/local/src/sycamore/` while the agent process is the same checkout — previously the CLI hardcoded `~/.sycamore/data/chat.sock` regardless of where the agent had bound.

### Added

- **`src/socket/path.ts`** — pure `resolveChatSocketPath()` with a documented four-step resolution order. Shared by `src/app.ts` (server bind) and `src/cli/commands/chat.ts` (client default).
- **`CHAT_SOCKET_PATH` env var** — explicit override, wired through `config.chat.socketPath`. Documented in `.env.example`.
- **`RUNTIME_DIRECTORY` awareness** — systemd units declaring `RuntimeDirectory=sycamore` get `/run/sycamore/chat.sock` automatically, with ownership and mode managed by systemd.
- **15 new tests** in `tests/socket-path.test.ts` covering every branch of the resolver (explicit absolute + relative, blank override, systemd dir, dev default, prod default).

### Changed

- **CLI socket default** is no longer `~/.sycamore/data/chat.sock` — it now mirrors the server's resolution. `--socket <path>` still overrides.
- **Server bind** creates the socket's parent directory if missing (`mkdirSync(dirname(socketPath), { recursive: true })`), so a fresh dev checkout can start without manually creating `var/`.
- **`docs/api.md`**, **`docs/cli.md`**, **`docs/installation.md`** refreshed — removed stale "planned" markers on shipped routes, documented the socket-path resolution order, consolidated `sycamore` / `sycachat` into the single-binary reality.

## [0.16.0] - 2026-04-14

M9 Flow B: long-running background tasks. The big one. Tasks are self-scheduled, goal-driven units of work that iterate toward a terminal state over hours or days, with frozen genesis context from the conversation that spawned them, model escalation on demand, graceful cancellation, and automatic reporting back to the parent conversation on completion.

Tasks are distinct from cron handlers (Flow C): tasks converge on a goal and terminate, crons recur forever. A cron-fired handler can spawn a task — that's the canonical "weekly check for new WooCommerce release, spawn a bounded task to rebase the patch" pattern.

### Added

#### Flow B runtime (M9.0 – M9.10)

- **Shared tool-loop dispatcher** (`src/chat/dispatch.ts`) — extracted from `src/socket/server.ts`; consumed by Flow A (chat), Flow B (task iteration), and Flow C (event handler). `ToolContext` gains a `flow` discriminator so tools can branch on origin where it matters.
- **Schema** — `parent_task_id`, `escalation_model_alias`, `active_model_alias`, and `max_iteration_seconds` added to the `tasks` table via an alterTable migration. `recoverInflightTaskIterations()` in `db/bootstrap.ts` pushes stranded iterations back to waiting on the next boot.
- **Workspace helper** (`src/tasks/workspace.ts`) — slug derivation, short-id collision suffixing, safety validation rejecting anything inside `~/.sycamore/`. TOML `[tasks].workspace_root` default `~/Projects/`.
- **Genesis snapshot** (`src/tasks/genesis.ts`) — freezes everything above the consolidation watermark at task-creation time into the task row. Immutable afterwards. Turn-compression summaries are re-used where present.
- **Flow B request builder** (`src/tasks/request-builder.ts`) — memory tiers + task-context block + genesis messages + synthetic `task_iteration` trigger + control tools + allowed-tools subset. Context block carries last 5 self-summaries and principal-updates since the previous iteration.
- **Task-control tools** (`src/tasks/control-tools.ts`) — `task_self_summary`, `task_schedule_next` (absolute or relative duration), `task_finish`, `task_block`, `task_set_model`. Always present in Flow B regardless of `allowed_tools`.
- **Task-management tools** (`src/tasks/management-tools.ts`) — `task_create`, `task_list`, `task_cancel`, `task_unblock`, `task_update`. Callable from any flow with owning-principal-only checks (admin CLI bypasses).
- **Lifecycle functions** (`src/tasks/lifecycle.ts`) — low-level `createTask`, `listTasks`, `getTask`, `cancelTask`, `unblockTask`, `appendPrincipalUpdate`.
- **Iteration executor** (`src/tasks/iteration-executor.ts`) — the capstone runtime. One call runs an iteration end-to-end: builds the request, dispatches with a wall-clock cap, persists the iteration, reconciles the task state. Fallback for stuck iterations (agent ends without a control tool → short retry). Failure path (provider error, timeout) → iteration marked failed, task back to waiting with 5-minute retry.
- **Scheduler integration** — `queryDueTasks()` + `hasInflightIteration()` in `src/scheduler/queries.ts`. `maxConcurrentTaskIterations` sub-cap (default 1) in addition to the global `maxConcurrentRuns`. Wired into `runTick()`.
- **Lifecycle state machine** (`src/tasks/state-machine.ts`) — full transition table, `transitionTask()` with atomic conditional UPDATE for race-safe transitions. Graceful cancellation: a mid-iteration `task_cancel` wins over the agent's `task_finish`; the executor finalises `cancelling → cancelled` when the iteration wraps up. Operator-override edge `failed → waiting` for `task retry`.
- **Terminal-state reporting** (`src/tasks/reporter.ts`) — on completed/cancelled/blocked, enqueues a `task_report` trigger pointing at the parent conversation (if any). Parentless tasks deliver via tools.

#### Admin CLI task commands (M9.11)

- `sycamore task show <id>` enhanced — active vs primary vs escalation model, parent conversation/task, block reason+needs when blocked, last 5 principal-updates, final report when completed, iteration list with done/in-flight glyph.
- `sycamore task iterations <id>` — full iteration history with request/response byte counts.
- `sycamore task cancel <id>` — operator-override graceful cancel.
- `sycamore task unblock <id> --note "..."` — operator-override unblock with a note the next iteration sees.
- `sycamore task retry <id>` — wake a waiting task now (bypass retry cooldown); resurrect a failed task via `failed → waiting` state-machine edge.
- Short-id prefix matching with ambiguity detection via a shared `lookupTask()` helper.

#### Documentation (M9.12)

- `docs/tasks.md` — operator-facing guide: task-vs-cron, starting tasks from chat, the iteration loop, workspace conventions (`TASK.md`, `TESTING_NOTES.md`, sprint alternation), model escalation, CLI steering, reporting-back mechanics, do/don't anti-patterns. Linked from `docs/README.md`.

### Testing

- 131 new tests across 8 new test files (`dispatch`, `tasks-workspace`, `tasks-genesis`, `tasks-request-builder`, `tasks-control-tools`, `tasks-lifecycle`, `tasks-management-tools`, `tasks-iteration-executor`, `tasks-state-machine`, `tasks-reporter`). Test suite is 690 total, all passing.

## [0.15.0] - 2026-04-14

Per-turn compression: oversized tool results and assistant replies are summarised in-place shortly after a turn completes, so a single large `file_read` or `web_fetch` no longer inflates every subsequent turn's input tokens.

### Added

#### Per-turn compression sweep (M5b.9)

- Shadow columns on `turns`: `trigger_summary`, `assistant_blocks_summary`, `tool_results_summary`, `compressed_at`, `compression_attempts`. Summaries take precedence over raw content when the request builder reloads history, so a single oversized paste or tool result is no longer re-sent on every subsequent turn.
- `MemoryStrategy.compressTurn(turnId)` contract. `standard-2026-04` implements it: three separate prompts (`compression-trigger-prompt.md`, `compression-assistant-prompt.md`, `compression-tool-results-prompt.md`), three per-field enable flags and token thresholds. Defaults: trigger OFF (human words preserved), assistant ON at 1K tokens, tool_results ON at 500 tokens.
- `src/chat/compression-sweep.ts` runs after every completed turn and before the consolidation check. Self-healing: a sweep that fails partway through is picked up by the next sweep. Retry cap (`maxAttempts=3`) prevents a pathologically uncompressible turn burning tokens forever.
- TOML `[memory.compression]` section with `enabled` and `model_alias` (default `"fast"`).
- Token estimator now counts summaries when present, so consolidation sees the on-the-wire size.

### Developer

- CLAUDE.md: size-based decisions about LLM content must measure in estimated tokens via `src/memory/token-estimator.ts` — not chars, bytes, or lines.

## [0.14.0] - 2026-04-13

Memory consolidation pipeline, dream process, Flow C builder, filesystem tools, and numerous CLI improvements. The biggest release yet — the agent now actively manages its own memory.

### Added

#### Memory consolidation — conversation → short-term (M5b, complete)

- `memory_strategy_state` migration for per-strategy, per-scope runtime state as flexible JSON blobs.
- TOML config for `[memory.consolidation]`, `[memory.short_term]`, `[memory.long_term]`, `[memory.dream]` subsections. Strategy-agnostic structure.
- Conversation token estimator (chars ÷ 4 heuristic) with per-turn breakdown.
- Consolidation trigger fires after each turn when estimated tokens exceed threshold (default 8K). `minKeepTurns` safeguard (default 8) prevents over-aggressive compression.
- Consolidation prompt template produces dense, faithful prose that preserves detail for conversational continuity. Converts relative dates, strips credentials, flags bio-worthy and core-worthy items.
- Consolidation executor selects turns, sends to LLM (cheap model, low temperature), writes result to short-term memory file, updates watermark in strategy state.
- Request builder respects consolidation watermark — `loadConversationHistory()` skips turns already consolidated into short-term memory.
- Per-turn short-term writer (`writeShortTermEntry`) removed — consolidation is now the path into short-term memory.

#### Dream process — short-term → long-term → core (M19, partial)

- Dream prompt template: aggressive compression of short-term dense prose into long-term bullet points. Deduplicates against existing long-term content. Discards tool descriptions, ephemeral opinions, and aging example values.
- Dream executor reads all short-term files, sends to LLM, parses response into long-term updates, bio updates, and core updates. Writes each to the appropriate location, deletes processed short-term files, updates global strategy state.
- Each dream run produces its own timestamped file in `long-term/` for natural deduplication across runs.
- `sycamore memory dream` CLI command for manual triggering.
- `/dream` chat slash command for in-conversation triggering.
- Template READMEs removed from `long-term/` and `short-term/` template directories — they were being re-provisioned on restart and injected as memory content.

#### Strategy restructure

- Memory strategies moved into per-strategy directories: `src/memory/strategies/standard-2026-04/strategy.ts` with prompt templates as `.md` assets alongside the implementation.
- Generic `loadConsolidationPrompt()` loader with `{{variable}}` substitution.

#### Flow C request builder (M13.2)

- `buildHandlerRequest()` assembles memory + handler runbook body into `system[]`, single trigger user message, handler tool subset. Produces same `CanonicalRequest` as Flow A.
- 7 tests covering memory+runbook assembly, empty runbook, params, flow scope.

#### Cron improvements

- `CronTrigger` updated with `cronJobId`, `firedAt`, and optional `prompt` for conversational mode.
- `sycamore cron list` and `sycamore cron show` CLI commands (read-only).

#### Filesystem tools

- `file_read` tool: read files as UTF-8 with path resolution (absolute, ~/prefixed, relative from home), 5MB size limit, binary detection, line range support. 16 tests.
- `file_list` tool: directory listing with entry type, size, mtime, hidden file filtering, alphabetical sort, max entries cap. 13 tests.
- Shared `resolveToolPath()` in `src/tools/path-resolve.ts` for consistent path handling across filesystem tools.

#### CLI improvements

- `/info` now shows estimated conversation tokens, consolidation threshold percentage, and watermark state.
- Multi-line input in chat CLI via trailing backslash continuation (`\` at end of line).

### Changed

- Memory TOML config restructured into nested subsections replacing flat fields.
- Placeholder `sycamore.toml` template updated with new memory config structure.

## [0.13.0] - 2026-04-13

In-chat model switching and improved conversation info.

### Added

- `/models` slash command — lists all configured model aliases with their resolved provider/model targets, highlighting the current conversation's model.
- `/model <alias-or-target>` slash command — switches the conversation's model mid-chat. Accepts alias names (`fast`, `chat`) or direct targets (`anthropic/claude-opus-4-6`). The switch persists in the DB, so reconnecting to the conversation uses the last-set model.
- `/info` now fetches live data from the server: conversation ID, title, current model (with alias name if applicable), and turn count.
- Socket protocol: `models`, `set_model`, `info` client messages; `models_list`, `model_set`, `info_response` server messages.

## [0.12.0] - 2026-04-13

Address book, SO_PEERCRED socket authentication, M13/M14 infrastructure (handler executions, cron jobs, runbook loader, cron parser).

### Added

#### Address book (M21, partial)

- `src/db/migrations/20260413080000_create_contacts.ts` — `contacts` table with `display_name`, `slug` (unique), `principal_id` FK, `bio_path`, `notes`, `metadata`.
- `src/db/migrations/20260413080001_create_contact_identifiers.ts` — `contact_identifiers` table with `kind`, `value`, `label`, `is_primary`, `gateway_allowed`, `verified`. Unique constraint on `(kind, value)`.
- `src/contacts/slugify.ts` — `toBaseSlug()` and `generateUniqueSlug()` for contact slug generation with collision-safe suffixing.
- `src/contacts/queries.ts` — contact resolution queries: `findContact()`, `findContactWithIdentifiers()`, `listContacts()`, `listContactsWithCounts()`, `resolveByIdentifier()`, `findIdentifiers()`, `findContactByPrincipal()`.
- `src/contacts/bio-loader.ts` — loads contact bio markdown files from `~/.sycamore/address-book/<slug>.md` at request time (no caching, same pattern as handler runbooks).
- `src/contacts/peer-resolve.ts` — `resolvePeerToPrincipal()`: UID → `/etc/passwd` username → `posix_login` contact identifier → contact → principal. Used by socket auth.
- `src/cli/commands/contact.ts` — full address book CLI: `create`, `list`, `show`, `add-id`, `remove-id`, `set-flags`, `link-principal`, `unlink-principal`, `delete`. Bio file auto-provisioned on `create`.
- `addressBook` added to `SycamoreDirectories` (`~/.sycamore/address-book/`), auto-created at boot.
- Contact bio injection into Flow A `system[]` context — the principal's bio file is loaded and appended as a system block on every chat request.
- 39 new tests across `tests/contacts.test.ts` and `tests/migrations.test.ts`.

#### SO_PEERCRED socket authentication (M11.2)

- Socket server now resolves peer credentials via `peercred` package on every connection. Chain: socket UID → username → `posix_login` contact identifier (with `gateway_allowed=1`) → contact → principal.
- Per-connection principal tracking — each socket session uses its own resolved principal, not a shared server-wide ID.
- Development fallback: if peer resolution fails in dev/test mode, falls back to the dev principal with a warning log. Production mode rejects the connection with a specific error message.
- New dependency: `peercred` (SO_PEERCRED bindings for Node.js).

#### M13/M14 infrastructure

- `src/db/migrations/20260412080007_create_handler_executions.ts` — `handler_executions` table for Flow C (event/handler) result storage. FK to `trigger_queue`, indexed on `(event_type, created_at)` and `(severity, created_at)`.
- `src/db/migrations/20260412080008_create_cron_jobs.ts` — `cron_jobs` table with two-mode support (`conversational`/`system`), schedule expressions, IANA timezone, firing tracking.
- `src/handlers/types.ts` + `src/handlers/runbook-loader.ts` — handler runbook loader with YAML frontmatter parsing (via `gray-matter`), file resolution (exact → prefix → `default.md` → none), and direct path loading for system crons.
- `src/cron/schedule.ts` — cron schedule utilities wrapping `cron-parser`: `validateScheduleExpression()`, `computeNextFireTime()`, `computeNextFireTimes()` with timezone support.
- `queryDueCrons()` and `hasInflightHandlerExecution()` in `src/scheduler/queries.ts`, wired into `runTick()` with per-handler serialization for system crons.
- `CronJobRow` type in `src/scheduler/types.ts`.
- New dependencies: `gray-matter` (YAML frontmatter parsing), `cron-parser` (schedule expression parsing).
- 63 new tests across runbook-loader, cron-schedule, scheduler, and migration test files.

### Changed

- `ChatSocketDeps` now includes `addressBookDir` for bio loading.
- Socket server `ConnectionState` now tracks `principalId` per-connection.

## [0.11.0] - 2026-04-12

REST API surface (M12, partial). Bearer-token authentication, event ingestion, and OpenAPI spec.

### Added

- `src/http/auth.ts` — bearer-token authentication middleware. Validates `Authorization: Bearer syc_...` against the `api_keys` table with scrypt verification. Checks revocation, expiry, and per-route scope requirements. `admin` scope bypasses all scope checks. Opportunistic `last_used_at` tracking. Factory function `requireScope(scope, db)` returns a Fastify preHandler hook.
- `src/http/routes/events.ts` — `POST /events` endpoint for external event ingestion. Requires `events.post` scope. Accepts `kind`, `source`, `metadata`, and optional `conversation_id`. Inserts into `trigger_queue` as a pending trigger for the scheduler. Auto-creates a conversation if the principal has none.
- `src/http/routes/openapi.ts` — `GET /openapi.json` returns an OpenAPI 3.1 specification describing all public endpoints, including the events endpoint with its auth requirements.
- `EventTrigger` type in `src/chat/triggers.ts` with rendering support for event kind, source, and metadata.
- 20 new tests: 11 auth middleware tests, 9 event endpoint tests (410 total).

## [0.10.0] - 2026-04-12

Five new core tools: calculator, random values, systemd service status, network info, and Debian package queries. All are read-only, `mcp_exposable: true`, and designed to work on headless tool-server nodes without `shell_exec`.

### Added

- `src/tools/calculate.ts` — `calculate` tool: safe arithmetic evaluator with Math functions (sqrt, pow, abs, round, sin, cos, etc.) and constants (PI, E). Expression validation rejects anything outside a strict allowlist of numeric characters and known function names.
- `src/tools/random.ts` — `random` tool: cryptographically random values via `crypto.randomInt`. Modes: integer (range), float, coin flip, dice roll (N sides), pick from list. Supports `count` for multiple results.
- `src/tools/service-status.ts` — `service_status` tool: queries systemd unit state via `systemctl show`. Returns active/sub state, description, uptime, PID. Supports both system and user services (`--user`). Input validated against a strict service name pattern.
- `src/tools/network-info.ts` — `network_info` tool: hostname, network interfaces with IP/MAC addresses, DNS resolvers. Uses Node's `os.networkInterfaces()` and parses `/etc/resolv.conf`. No shell commands needed.
- `src/tools/package-info.ts` — `package_info` tool: Debian/Ubuntu package queries via `dpkg-query` and `apt-cache`. Reports installed state, installed version, available version, description, architecture. Read-only — never installs or modifies.
- 55 new tests across 5 test files.

## [0.9.0] - 2026-04-12

First working tool and the tool execution loop. The agent can now call tools during a conversation and use the results to inform its response.

### Added

- `src/tools/date-time.ts` — `date_time` tool: returns current date, time, timezone, UTC offset, day of week, and unix epoch. No input required. `dev_only: false`, `mcp_exposable: true` — designed for both local use and read-only tool-server deployments over MCP.
- Tool execution loop in `src/socket/server.ts`: when the LLM returns `tool_use` blocks, the server executes them via the tool registry, builds `tool_result` messages, and sends a follow-up request. Loops until `end_turn` (safety cap: 10 rounds). Aggregates token usage across all rounds. Tool results stored in DB for accurate conversation history replay.
- `ChatSocketDeps` now accepts a `toolRegistry` alongside `enabledTools`, so the socket server can look up and execute tools at dispatch time.
- 4 new tests in `tests/tools-date-time.test.ts`.

## [0.8.0] - 2026-04-12

Interactive chat CLI. Talk to your agent from the terminal with full conversation history and memory.

### Added

#### Interactive chat CLI (M11, partial)

- `src/socket/server.ts` — `ChatSocketServer` class: Unix domain socket listener at `~/.sycamore/data/chat.sock`. Newline-delimited JSON protocol. Synchronous Flow A dispatch (same path as POST /chat). Sends welcome on connect with principal info and active conversation. Handles chat, new conversation, and ping messages. Cleans up socket file on shutdown.
- `src/socket/types.ts` — protocol message types: `ClientMessage` (chat, new, ping) and `ServerMessage` (welcome, response, error, pong, new_conversation) as discriminated unions.
- `src/cli/commands/chat.ts` — `sycamore chat` subcommand: connects to the agent's Unix socket and provides an interactive REPL. Readline-based prompt, formatted assistant responses (indented, with model/provider/token usage/elapsed time), slash commands (`/new`, `/quit`, `/info`, `/help`). Auto-resumes the most recent active conversation. Graceful disconnect on Ctrl+C/Ctrl+D.
- Socket server wired into `src/app.ts`: starts after HTTP server, stops on shutdown before other services.
- 9 new tests in `tests/socket.test.ts`: socket lifecycle, welcome messages, chat dispatch with stub provider, new conversation, ping/pong, error handling, database persistence of turns.

## [0.7.0] - 2026-04-12

Scheduler infrastructure and admin CLI. The agent can now process async work from the trigger queue, and operators have a polished command-line tool for managing principals, API keys, conversations, and database backups.

### Added

#### Scheduler (M8)

- `src/scheduler/index.ts` — `Scheduler` class with in-process EventEmitter wake loop and 60-second safety-net `setInterval`. Re-entrancy-safe `runTick()` with global concurrency cap (`max_concurrent_runs`, default 4). Graceful shutdown waits for in-flight work up to `shutdown_grace_seconds`.
- `src/scheduler/queries.ts` — `queryPendingTriggers()` finds ready trigger_queue rows ordered FIFO; `hasInflightTurn()` checks per-conversation serialization.
- `src/scheduler/trigger-runner.ts` — dispatches a trigger through the existing Flow A pipeline (render → alias → provider → turn). Exponential backoff retries for transient failures (429, 5xx, network). Terminal failures after retry limit.
- `src/scheduler/types.ts` — `TriggerQueueRow`, `SchedulerConfig` with defaults, `TriggerRunnerDeps`.
- `src/db/migrations/20260412080005_create_trigger_queue.ts` — trigger_queue table with `(status, not_before)` and `(target_kind, target_id)` indexes.
- TOML `[scheduler]` config section: `fallback_tick_seconds`, `max_concurrent_runs`, `candidate_budget_per_tick`, `shutdown_grace_seconds`, `trigger_retry_limit`, `trigger_retry_backoff_seconds`.
- `recoverInflightTriggers()` in `src/db/bootstrap.ts` — resets processing triggers to pending on startup.
- Scheduler wired into `src/app.ts`: starts after server listen, stops before server close on shutdown.
- 22 new tests in `tests/scheduler.test.ts`.

#### Admin CLI (M10)

- `bin/sycamore` — shebang entry point using tsx in development and compiled `dist/cli/index.js` in production.
- `src/cli/index.ts` — commander-based CLI program with version, help, and six command groups.
- `src/cli/db.ts` — standalone Knex instance for the CLI with WAL mode and busy_timeout.
- `src/cli/format.ts` — output formatting: aligned tables, key-value display, relative time, UUID shortening, text truncation.
- `src/cli/commands/principal.ts` — `sycamore principal create|list|show|delete`. Cannot delete system principal; warns about active conversations.
- `src/cli/commands/apikey.ts` — `sycamore apikey issue|list|revoke`. Generates `syc_dev_` / `syc_live_` prefixed keys with scrypt hashing. Full key shown exactly once at issuance. Scope validation against the v1 scope namespace.
- `src/cli/commands/conversation.ts` — `sycamore conversation list|show`. Shows turn history with provider, model, token usage, and response preview. Supports short ID prefix lookup.
- `src/cli/commands/task.ts` — `sycamore task list|show`. Read-only; mutation commands defer to M9.
- `src/cli/commands/trigger.ts` — `sycamore trigger list|show`. Shows trigger queue state for scheduler debugging.
- `src/cli/commands/database.ts` — `sycamore database backup|restore`. Engine-specific (sqlite3/pg_dump/mysqldump). Output to stdout for composability with pipes.
- `src/db/migrations/20260412080006_create_api_keys.ts` — api_keys table: key_id (unique), key_hash (scrypt), scopes (JSON), label, expiry, revocation tracking.
- `commander` added as a production dependency.
- 26 new tests in `tests/cli.test.ts`.

#### Infrastructure

- SQLite WAL mode (`PRAGMA journal_mode = WAL`) and busy_timeout (`PRAGMA busy_timeout = 5000`) enabled in `src/db/index.ts`, `knexfile.ts`, and test helpers. Allows safe concurrent access from the agent and CLI.
- `ecosystem.config.js.example` — PM2 fork-mode deployment template with restart policy, log paths, and `kill_timeout` exceeding the scheduler's grace period.
- ESLint override for `src/cli/**/*.ts` allowing `console.log` (CLI output is its job).
- Test helpers: `insertApiKey()`, `insertTriggerQueueEntry()`.

## [0.6.0] - 2026-04-12

Second adapter milestone. OpenRouterProvider validates that the canonical types work with a non-Anthropic API. Startup crash recovery ensures conversation history stays consistent after unclean shutdowns.

### Added

#### OpenRouterProvider (M7)

- `src/providers/openai-format.ts` — shared canonical-to-OpenAI-format mapping functions, usable by any OpenAI-compatible provider. System-block flattening (multiple blocks joined, cache hints dropped), message remapping with 1-to-N expansion (canonical `tool_use`/`tool_result` blocks → OpenAI `tool_calls`/`role:"tool"` messages), tool definition wrapping, response mapping (finish_reason → StopReason, tool_calls → ToolUseBlock with malformed-JSON fallback), and usage mapping.
- `src/providers/openrouter.ts` — `OpenRouterProvider` extending `ModelProvider`. Uses plain `fetch` (no SDK dependency). Capabilities: `streaming: false`, `cacheControl: false`, `nativeTools: false`. Injectable `baseUrl` for testing. Headers include `HTTP-Referer` and `X-Title` per OpenRouter TOS. Maps `stopSequences` to OpenAI's `stop` field.
- `OPENROUTER_API_KEY` environment variable added to config module and `.env.example`. Provider registers at startup when the key is present; appears in the startup summary as configured/not configured.
- `tests/providers-openrouter.test.ts` — 37 tests covering: system-block flattening (multiple blocks, single, empty, cache-hint drop), message mapping (string passthrough, assistant text+tool_use merge, tool_use-only with null content, user tool_result expansion to role:tool, mixed content, multi-tool round-trip), tool def wrapping, response mapping (text, tool_calls, mixed, all finish_reasons, null content, empty choices, malformed arguments), usage mapping, and provider send (headers, URL, model passthrough, system present/absent, tools present/absent, optional params, canonical response shape, HTTP errors, network errors).

#### Startup crash recovery (M6.5)

- `recoverInflightTurns()` in `src/db/bootstrap.ts` — runs on every startup in all environments. Finds turns with `completed_at IS NULL` (interrupted by previous crash or unclean shutdown) and marks them failed with a descriptive error in `assistant_blocks`. Idempotent.
- Called from `src/app.ts` after migrations, before provider registration.
- `tests/bootstrap.test.ts` — 6 tests: no in-flight turns, single recovery, multiple recovery, completed turns untouched, idempotency, empty table.

#### Startup improvements

- Placeholder `sycamore.toml` created on first boot if none exists, with commented-out sections for aliases, tools, and directories.
- TOML config file path shown in the startup diagnostic summary.

## [0.5.0] - 2026-04-12

First conversational milestone. Sycamore can hold multi-turn conversations with Claude via the Anthropic Messages API, backed by persistent conversation history and a three-tier memory system.

### Added

#### Flow A chat request builder + turn lifecycle (M6, partial)

- `src/chat/request-builder.ts` — Flow A request builder: loads conversation history from DB, assembles memory via the active strategy into system blocks with cache hints, appends the new user message, includes enabled tool schemas, and returns a `CanonicalRequest` ready for provider dispatch.
- `src/chat/triggers.ts` — trigger rendering: converts `human`, `cron`, and `task_report` triggers into user messages. The model sees triggers as user messages, not as a special protocol.
- `src/chat/turn-manager.ts` — turn lifecycle: `createConversation()`, `createInflightTurn()` (completed_at = null for crash detection), `completeTurn()` (stores response, usage, provider/model), `failTurn()` (marks with error).
- `src/http/routes/chat.ts` — `POST /chat` endpoint accepting `{message, conversation_id?, model_alias?}`. Creates conversation if needed, builds request, dispatches to provider, stores turn, returns response with usage. Dev-mode only (no auth — production auth is M12).
- `src/db/bootstrap.ts` — auto-migrate in development mode, auto-create a dev principal when no principals exist. Production requires explicit migration and admin CLI principal creation.
- `src/http/server.ts` updated to accept extra route plugins, enabling the chat route to be wired in from app.ts.
- App startup now runs migrations, bootstraps a dev principal, and wires the chat route with all dependencies (DB, memory strategy, aliases, tools, principal).
- `tests/chat.test.ts` — 15 tests covering: trigger rendering (human, cron, task_report), conversation history loading (empty, multi-turn, in-flight exclusion), turn manager (creation, sequencing, completion, failure), and request builder (memory assembly, history inclusion, tool passthrough).

#### ModelProvider abstraction + AnthropicProvider (M4, partial)

- `src/providers/types.ts` — canonical request/response types: `CanonicalRequest` (system blocks with cache hints, messages, tools, generation parameters, resolved target), `CanonicalResponse` (content blocks, stop reason, usage, model, provider), `ResolvedTarget` (provider + model pair), and all content block types (`TextBlock`, `ToolUseBlock`, `ToolResultBlock`).
- `src/providers/base.ts` — `ModelProvider` abstract class with `name`, `capabilities` (streaming, cacheControl, nativeTools), and abstract `send()`. Provider registry: `registerProvider()`, `getProvider()`, `listProviders()`, `clearProviders()`.
- `src/providers/anthropic.ts` — `AnthropicProvider` implementing non-streaming Messages API via `@anthropic-ai/sdk`. Maps system blocks with cache_control hints, content blocks (text, tool_use, tool_result), generation parameters, and usage tracking (including cache read/write tokens). Streaming deferred to M11.
- `src/providers/aliases.ts` — model alias resolution with indirection support. Purpose-based aliases (`chat`, `fast`, `research`, `coding`) map to `provider/model` targets. Aliases can point to other aliases. Cycle detection and depth limiting. `buildAliasMap()` merges TOML overrides on top of defaults.
- Default aliases: `default` → `chat` → `anthropic/claude-sonnet-4-6`, `fast` → `anthropic/claude-haiku-4-5`, `research` and `coding` → `anthropic/claude-sonnet-4-6`.
- `ANTHROPIC_API_KEY` environment variable added to config module and `.env.example`. Provider only registers if the key is present.
- TOML config extended with `[providers]` and `[aliases]` sections.
- Startup summary now shows "Providers" (configured/not configured) and "Model aliases" sections.
- `@anthropic-ai/sdk` added as a production dependency.
- `tests/providers-aliases.test.ts` — 13 tests: direct resolution, single and multi-level indirection, unknown alias, cycle detection, self-reference, nested provider paths, buildAliasMap defaults vs overrides, all default aliases validate.
- `tests/providers-base.test.ts` — 4 tests: registration, lookup, duplicate rejection, listing.
- 4 new startup summary tests for providers and aliases sections.

#### Memory file layer (M5)

- `src/memory/types.ts` — `MemoryStrategy` interface with four methods (`assembleContext`, `consolidateConversation`, `consolidateTask`, `dream`), `MemoryBlock` type with tier and cache hints, `MemorySnapshot` for change detection, `MemoryScope` for flow-aware assembly.
- `src/memory/manager.ts` — strategy registry: `registerStrategy()`, `resolveStrategy()` with fail-loudly on unknown names listing available strategies, `listStrategies()`, `clearStrategies()` for test isolation.
- `src/memory/strategies/standard-2026-04.ts` — the default memory strategy. `assembleContext` reads SOUL.md (ephemeral cache), long-term memory directory (ephemeral cache), and short-term memory directory (no cache) and returns ordered blocks. Multiple files per tier are merged with `---` separators. Missing files/directories handled gracefully. `snapshot()` computes an mtime-based fingerprint for cache invalidation. Consolidation and dream methods stubbed for M19.
- `MEMORY_STRATEGY` environment variable — strategy slug, defaults to `standard-2026-04`. Unknown names cause a startup error. Added to config module and `.env.example`.
- `DEFAULT_MEMORY_STRATEGY` constant in `src/constants.ts`.
- Template memory files in `templates/`: `SOUL.md` (agent identity template), `memory/long-term/README.md`, `memory/short-term/README.md` — documentation-by-example for operators.
- App startup now registers the standard strategy, resolves the configured strategy, and passes it to the startup summary.
- Startup summary shows the active memory strategy name.
- `tests/memory.test.ts` — 23 tests covering: strategy manager (registration, duplicates, unknown names, listing), assembleContext (empty state, each tier individually, all three tiers in order, empty SOUL.md skipped, missing directories, non-.md files ignored, multi-file merging), snapshot (fingerprint stability, change detection), and stubs (consolidation and dream don't throw).
- 2 new startup summary tests for the memory strategy display.

#### Well-known directories and TOML config loader

- `src/directories.ts` — well-known directories module resolving a standard set of paths to absolute strings at startup. Sycamore-specific: `sycamore` (`~/.sycamore/`), `handlers`, `memory`, `data` (`./var/`), `tools` (`~/tools/`), `workspaces`. Host user directories (best-effort): `documents`, `downloads`, `pictures`, `music`, `videos`. All paths resolved absolute — no tildes ever escape this module. Every path is overridable via `[directories]` in `sycamore.toml`. Sycamore-specific directories are ensured to exist at boot.
- `src/config/toml.ts` — TOML config loader reading `~/.sycamore/sycamore.toml` via `smol-toml`. Parses `[directories]` overrides and `[tools]` enablement (with per-tool settings). Missing file is not an error — all sections have sensible defaults. Malformed TOML is a startup failure.
- `smol-toml` dependency added (~15KB, zero-dep, ESM-native TOML parser).
- TOML `[tools].enabled` takes precedence over `TOOLS_ENABLED` env var when both are set.
- Startup diagnostic summary now includes a "Directories" section showing the resolved paths for `sycamore`, `tools`, `workspaces`, `data`, `handlers`, and `memory`.
- App startup (`src/app.ts`) now loads `sycamore.toml`, resolves directories with any TOML overrides, and ensures Sycamore-specific directories exist before booting the server.
- `tests/directories.test.ts` — 18 tests: tilde expansion, absolute resolution, default paths, no-tilde guarantee, all-absolute guarantee, overrides (absolute, tilde-prefixed, sycamore root cascading, individual child override, data override).
- `tests/config-toml.test.ts` — 9 tests: empty file, directories section, tools.enabled array, per-tool settings, tools.defaults, full config, unknown sections, malformed TOML, missing file.
- 3 new tests in `tests/startup-summary.test.ts`: directories section rendering, data directory, overridden paths.

## [0.4.0] - 2026-04-12

### Added

#### Tool registry (M3)

- `src/tools/types.ts` — `Tool` interface with identity, categorization (six categories), authorization (required scopes, availability contexts), execution metadata (timeout, cost hint, dev_only, mcp_exposable), canonical schema rendering, and handler. Supporting types: `ToolResult` (success/error envelope that never throws), `ToolContext` (minimal for now — env only; Principal, dispatch, audit arrive in later milestones), `CanonicalToolSchema`, and all union types (`ToolCategory`, `CapabilityTag`, `AvailabilityContext`, `CostHint`).
- `src/tools/registry.ts` — `ToolRegistry` class implementing Layer 1 (operator enablement) and dev_only filtering. `register()` rejects duplicates at startup; `enable()` validates names against the registered set (catches typos); `getEnabled()` returns the intersection of operator-enabled and environment-allowed tools; `getEnabledSchemas()` returns canonical schemas ready for provider adaptation.
- `src/tools/schema.ts` — Provider-specific tool schema rendering. `toAnthropicSchema()` preserves the canonical shape (Anthropic's format is the reference the canonical shape was modelled on). `toOpenAISchema()` wraps it in the `{type: "function", function: {name, description, parameters}}` envelope used by OpenRouter, Ollama, and OpenAI-compatible APIs.
- `src/tools/shell-exec.ts` — `shell_exec` tool: runs commands via `bash -c`, captures stdout/stderr/exit code, configurable timeout (default 30s), dev_only, not MCP-exposable. Non-zero exits and timeouts are reported as `ToolResult` errors — the handler never throws.
- `TOOLS_ENABLED` environment variable — comma-separated list of tool names the operator enables (Layer 1). All tools are disabled by default. Unrecognised names cause a startup error. Added to config module and `.env.example`.
- `tests/tools-registry.test.ts` — 14 tests: registration, lookup, duplicate rejection, enablement, unknown-name rejection, enable-set replacement, dev_only filtering across environments, schema rendering.
- `tests/tools-schema.test.ts` — 3 tests: Anthropic rendering preserves fields and returns a new object, OpenAI rendering wraps in function envelope.
- `tests/tools-shell-exec.test.ts` — 11 tests: metadata, canonical schema, stdout/stderr capture, non-zero exit codes, pipes, command substitution, && chaining, timeout, nonexistent command handling.
- 8 new `parseToolsEnabled` tests in `tests/config-parsers.test.ts`: undefined, empty, whitespace, single name, comma-separated, whitespace trimming, trailing commas, double commas.

#### Startup diagnostic summary

- `src/lib/startup-summary.ts` — pure renderer that formats a plain-text diagnostic banner showing environment, log level, database, HTTP bind address, and enabled/disabled tool status. No ANSI escape codes or control characters — renders identically to a terminal or a log file. Designed to grow as milestones land (providers in M4, socket in M11, gateways in M16).
- `STARTUP_SUMMARY` environment variable — `"true"` or `"false"`, defaults to `true` in development and `false` in production/test. Added to config module and `.env.example`.
- `parseBool` config parser — strict boolean parsing (`"true"` / `"false"` only, no truthy guessing), used by `STARTUP_SUMMARY` and available for future boolean config vars.
- App startup (`src/app.ts`) now builds a `ToolRegistry` at boot time, registers `shell_exec`, enables operator-configured tools, and prints the diagnostic summary (when enabled) before the "server listening" log line.
- `tests/startup-summary.test.ts` — 11 tests covering: version in header, environment, log level, SQLite path display, Postgres credential non-leak, HTTP URL, tool enabled/disabled status, empty-tools omission, 0-of-N display, no ANSI escapes, no carriage returns.
- 7 new `parseBool` tests in `tests/config-parsers.test.ts`: true, false, fallback, rejects "yes"/"1"/"TRUE"/empty.

## [0.3.0] - 2026-04-12

### Added

#### Core database schema (M2)

- Five Knex migrations creating the `principals`, `conversations`, `turns`, `tasks`, and `task_iterations` tables. All columns use Knex's portable DSL (`text`, `integer`) — no raw SQL, no `specificType` — so a single migration file works across SQLite, Postgres, and MySQL.
- Foreign key constraints on all cross-table references: `conversations.principal_id → principals`, `turns.conversation_id → conversations`, `tasks.principal_id → principals`, `tasks.parent_conversation_id → conversations`, `tasks.parent_turn_id → turns`, `task_iterations.task_id → tasks`.
- Unique constraints on `(conversation_id, sequence)` for turns and `(task_id, sequence)` for task iterations — enforcing strict monotonic ordering per parent.
- Indexes on scheduler-hot columns: `(status, next_run_at)` on tasks, `(trigger_kind, created_at)` on turns, `(principal_id, status)` on tasks.
- SQLite foreign key enforcement via `pool.afterCreate` hook issuing `PRAGMA foreign_keys = ON` per connection, in both the app (`src/db/index.ts`) and the Knex CLI (`knexfile.ts`).
- `knexfile.ts` updated to support all three environments (development, production, test) and all three DB clients (better-sqlite3, pg, mysql2) via environment variables.
- `tests/helpers/db.ts` — test helper module: `createTestDb()` spins up an in-memory SQLite instance with all migrations applied and FK enforcement enabled; factory functions (`insertPrincipal`, `insertConversation`, `insertTurn`, `insertTask`, `insertTaskIteration`) produce valid rows with sensible defaults.
- `tests/migrations.test.ts` — 22 tests covering: all five tables created, correct columns per table, indexes present, default values (`status`, `iteration_count`), unique constraint enforcement, FK constraint enforcement (six rejection cases), full rollback to empty state, and end-to-end factory-helper chain.

## [0.2.0] - 2026-04-11

This release bundles the M0 planning phase, the M1 TypeScript/Fastify/Knex scaffold, a set of house-rules conventions, a custom project logger, the first real test suite, and an end-user documentation scaffold. No runtime agent behaviour yet — Sycamore boots a Fastify server with `/` and `/health` routes and that's it. The groundwork for everything that comes next is now in place.

### Added

#### Planning (M0)

- Initial `README.md` establishing Sycamore's purpose, the one-node-one-agent rule, and the "let the OS do the security" design philosophy.

#### Scaffold (M1)

- `package.json` with Fastify 5, Knex 3, `better-sqlite3`, vitest, typescript-eslint, prettier. npm scripts: `dev`, `build`, `start`, `test`, `test:watch`, `lint`, `lint:fix`, `typecheck`, `format`, `format:check`, `migrate:*`.
- Strict TypeScript (`ES2023` / `NodeNext` / `noUnusedLocals` / `noUnusedParameters` / `noImplicitReturns` / `isolatedModules`) with separate `tsconfig.build.json` for the emit path.
- Fastify app with `GET /` and `GET /health` routes and graceful `SIGINT`/`SIGTERM` shutdown.
- Config loader (`src/config/env.ts`, `src/config/index.ts`) with a hard `.env` 0600 startup gate, fail-loudly parsers for `NODE_ENV`/`LOG_LEVEL`/`DB_CLIENT`/`HTTP_PORT`, and a strict "only this module reads `process.env`" rule.
- Knex instance wired to config (SQLite default, `.env`-switchable to Postgres or MySQL).
- Two vitest smoke tests exercising the real Fastify instance via `server.inject()`.
- `./var/` directory convention for all mutable runtime state (DB file, future blobs/logs/sockets). Tracked via `.gitkeep`; contents gitignored.

#### House rules and infrastructure

- `CLAUDE.md` — project conventions covering configuration (central config module, no scattered `process.env`, no direct `.env` editing), logging (custom logger, four levels, no silent failures, no `console.log`), style (readable over clever, no magic strings/numbers, fail loudly, strict TypeScript discipline), testing (vitest + Knex portable DSL), git workflow including a pre-commit checklist (`format`, `lint`, `typecheck`, `git diff --staged` review, planning-doc alignment, CHANGELOG updates), version-bumping policy, and a security-and-trust-rules summary.
- `src/constants.ts` — central constants module housing `LOG_LEVELS`, `NODE_ENVIRONMENTS`, `DB_CLIENTS`, `DEFAULTS`, `FILE_PERMISSIONS`, and `PROJECT` identity. All magic numbers and defaults now live here.
- `src/lib/log.ts` — lightweight project logger with `debug` / `info` / `warn` / `error` levels, level-gated via `LOG_LEVEL`, human-readable timestamped output with `key=value` structured context, stdout for `debug`/`info` and stderr for `warn`/`error`. Replaces Fastify's built-in pino entirely via `logger: false` + `disableRequestLogging` + request/response/error hooks.
- `src/http/server.ts` — `onRequest` / `onResponse` / `setErrorHandler` hooks route all request logging through the project logger in the project format.

#### Documentation (`docs/`)

- `docs/README.md` — end-user documentation landing page with audience notes (operators, integrators, contributors).
- `docs/installation.md` — system requirements, dev-mode install in four commands, production install outline with dedicated user and systemd hardening notes, directory layout.
- `docs/configuration.md` — every environment variable with defaults, directory conventions, fail-loudly parsing rules, and the "no `process.env` outside `src/config/`" internal rule.
- `docs/architecture.md` — one-agent-per-node, OS-as-boundary security with concrete filesystem/process/network/resource examples, memory tiers, three LLM request flows, triggers as the unifying abstraction, tasks vs cron vs events, email-is-never-chat posture with rationale, custom-scripts extension pattern (explicitly not a skills framework), and the four-layer tool enablement model.
- `docs/api.md` — current routes (`/` and `/health`), planned routes (`/events`, per-gateway webhooks, `/docs`, `/openapi.json`), deliberately-absent routes (`POST /chat`, resource CRUD), and bearer-token authentication.
- `docs/cli.md` — admin CLI (`sycamore`) with planned subcommand list, direct-DB local mode and remote API-key mode with `auth.toml` profile format, and interactive chat CLI (`sycachat`) with the full `SO_PEERCRED` + address book authentication flow spelled out step-by-step.

#### Tests

- `tests/smoke.test.ts` — two smoke tests exercising `GET /` and `GET /health` via `server.inject()`.
- `tests/config-parsers.test.ts` — 50 unit tests covering `parseNodeEnv`, `parseDbClient`, `parseLogLevel`, `parsePort`, and `buildDbConnection`. Exercises the happy path, every rejection case (short aliases, close-but-wrong spellings, case sensitivity, whitespace-padding, empty strings, out-of-range values, garbage), and verifies error messages list the valid options so future refactors can't silently erode the fail-loudly rule.

### Decisions

- **One node = one agent = one system user.** Multi-agent support within a single Sycamore process is explicitly out of scope; multi-agent topologies are a between-nodes MCP story.
- **The OS is the security boundary.** Sycamore does not reinvent filesystem / process / network / resource sandboxing.
- **v1 LLM providers: Anthropic + OpenRouter.** Anthropic is the reference implementation (rich path); OpenRouter validates the adapter path. OpenAI, Google Gemini, and Ollama are post-v1 drop-ins.
- **Inbound email is never a chat channel.** Arrival of email produces an `event` trigger carrying metadata only. Reading mail is a tool call; sending mail is a tool call. This generalises to any unauthenticated input source.
- **Tasks are a first-class entity separate from conversations.** They use their own request-construction flow (Flow B), their own lifecycle, and their own schema.
- **Single-principal conversations for v1.** Multi-principal (Slack/Discord-style shared threads) is deferred. Human-chosen topic threads are also deferred but the schema accommodates them as an additive change.
- **Licence changed from MIT to AGPLv3.** Sycamore is a self-hosted always-on agent and AGPL's network clause exists precisely to protect tools of this shape from being quietly absorbed into proprietary SaaS offerings. The operator is not interested in offering Managed Sycamore hosting, so the copyleft obligation costs them nothing while meaningfully protecting the upstream project from hostile commercialisation.
- **Address book as a first-class concept** for the agent's knowledge of humans. Contacts have typed identifiers (`email` / `phone` / `whatsapp` / `signal` / `telegram` / `matrix` / `posix_login` / …), may or may not be linked to a principal, and back all gateway allowlists. The agent can read contacts and _propose_ changes via a pending-review state, but never writes trust data directly.
- **LLM output may never mutate trust data.** A unifying security rule covering API keys, principal creation, scope grants, system-mode crons, and the address book. Reads are free; proposals land for human review; direct writes are admin-CLI only.
- **`.env` must be mode `0600` or the app refuses to start.** A hard startup gate on both the main app and the admin CLI, with no override flag.
- **Minimal REST surface.** The REST API is limited to health, docs, and authenticated webhook-style endpoints (`POST /events`, per-gateway webhooks). There is no `POST /chat` in v1 — interactive chat happens via the local Unix socket CLI or via WhatsApp. Routes will land in REST only when a concrete external consumer requires them.
- **`shell_exec` runs via `bash -c` with no in-app allowlist.** Full shell is available (pipes, redirection, globs, command substitution). Token-based allowlists are trivially bypassable under a shell and would create false security; OS-level controls (`$PATH`, systemd sandboxing, filesystem perms, containers) are the only real boundary.
- **Custom capabilities are scripts + memory, not a skills framework.** Operator-written executables on disk, described in memory, invoked via `shell_exec`. No skill manifest, no framework code, no registration step — just three pieces that already exist for other reasons, composed.
- **Internal pub/sub stays in-process via `EventEmitter`.** No MQTT, no Redis, no broker for internal wake signals. MQTT is valuable as an _external_ gateway (M18), not as an internal transport.
- **`NODE_ENV` over project-specific `SYCAMORE_ENV`.** Follow the standard Node convention so tooling (Knex environment selection, third-party libraries) integrates for free.
- **`./var/` for all mutable state.** Databases, blobs, logs, dev-mode sockets — everything runtime lives under `./var/` relative to the project root. Never at the repo root.

### Changed

- `LICENSE` replaced with the canonical AGPLv3 text from gnu.org.
- `README.md` gained a license section explaining the AGPLv3 rationale, and the license badge now reads AGPL-3.0.
- **README split into a lean summary plus `docs/`.** The README is now badges, a one-paragraph project summary, a minimal quick-start, and a links section pointing at `docs/`. The full planning-doc index that previously lived in the README is gone.
- **Config parsers extracted to `src/config/parsers.ts`** as pure, side-effect-free functions. `src/config/index.ts` now imports and calls them rather than defining them inline, which shrinks the index module and makes the parsing logic testable without triggering the `loadEnv()` startup side effect.
- **`parsePort` tightened.** Previously `HTTP_PORT=3000abc` would silently parse as `3000` (because `Number.parseInt` is lenient). Now any non-bare-integer string (whitespace, trailing garbage, decimal points) is rejected with a clear error. Genuinely fail-loudly instead of fail-silently.
- **`buildDbConnection` made pure.** It now takes `DB_FILE` and `DB_CONNECTION` as arguments rather than reading `process.env` directly. Keeps `process.env` access confined to the one place that builds the `config` object.
- **Environment variable renamed from `SYCAMORE_ENV` to `NODE_ENV`.** Values standardised to `development` / `production` / `test` (no short aliases). All planning docs and code paths updated.
