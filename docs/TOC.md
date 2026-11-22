---
title: Sycamore documentation
summary: The bundled operator + agent documentation: installation, the full sycamore.toml configuration reference, the admin-CLI reference, how memory/programs/media/activity work, connecting to MCP servers, and the chat-socket protocol for client authors. Reviewed against the code 2026-10-11; for anything not covered, prefer `sycamore <command> --help` over guessing.
updated: 2026-11-17
---

# Sycamore documentation: table of contents

These are the bundled docs, checked against the code. When asked about something
not covered below, say so and reach for `sycamore <command> --help` or the
operator. Don't infer config or behaviour from memory.

**This TOC is the allow-list.** A doc is part of _your_ working knowledge only if
it's listed below. Pages in `docs/` with `audience: public` in their frontmatter
(philosophy, positioning) are left out on purpose: they're opinion, not
reference, so don't treat them as authoritative.

Read the docs in the order listed here. Each subdirectory has its own `TOC.md`.

## Tutorials & walkthroughs

Walkthroughs and tutorials are on the Sycamore website
(<https://sycamore-ai.net/>), not bundled here. They're built around example
projects that don't exist on this node, so don't assume they do.

## Installing & configuring

- **[installation.md](./installation.md)**: from a fresh Linux box to a running
  agent: the agent-user / operator-user split, the one-time root setup, install,
  `sycamore init`, provider keys, the database, your operator principal + contact,
  and turning on memory upkeep (the dream and housekeeping timers) on day one.
- **[configuration-reference.md](./configuration-reference.md)**: the complete
  operator guide to `sycamore.toml`: every section, what each is for, when to
  change it, and the gotchas. Start here for "where do I configure X?". Exact
  defaults live in the shipped `sycamore-sample.toml`.
- **[cli.md](./cli.md)**: the `sycamore` admin CLI: shared conventions (short-id
  prefixes, `--force`, output shapes) and every command group: identity & trust,
  conversations, programs and triggers, memory & upkeep, hub components, and
  system plumbing. Mutating subcommands are marked; per `SAFETY.md` the agent must
  ask before using it.
- **[podman.md](./podman.md)**: running agents in rootless Podman, one per
  container, with `contrib/podman/sycamore-podman`: build an image from a git
  ref, create an agent, connect `sycamore-tui` over SSH, upgrade, back up and
  remove. How the container is put together (fixed uids, volumes, host keys).
- **[doctor.md](./doctor.md)**: `sycamore doctor`, the health check: what it
  checks, its options and exit statuses, and why it runs even when the daemon
  won't. Run it after every upgrade.

## How the agent works

- **[memory.md](./memory.md)**: the memory model: the five markdown tiers (SOUL,
  SAFETY, core, long-term, short-term), global vs per-contact, long-term memory as
  a catalog (`catalog_read`), how conversations flow into short-term then
  long-term, consolidation / the nightly dream / per-turn compression, hand-editing
  the files safely, and troubleshooting.
- **[slash-commands.md](./slash-commands.md)**: the in-conversation `/`-commands
  (`/new`, `/model`, `/info`, `/rename`, `/dream`, `/capture`, …): what each does,
  the argument grammar, and who can run what.
- **[housekeeping.md](./housekeeping.md)**: tidying memory and bios over time: the
  per-file vault (`sycamore vault list/diff/restore`), the bio and core tidies,
  the long-term decant of daily notes into topics, the prune targets, and the
  `backup` and `components` targets. Which targets to turn on from day one.
- **[backup.md](./backup.md)**: backing the node up: `[backup] dir`, the mirror
  and snapshots, `sycamore backup`, the `backup` housekeeping target, and your
  own `backup_search` / `backup_restore` / `backup_create` tools.
- **[components.md](./components.md)**: helpers shared through the hub:
  `[hub] url`, `sycamore components` to install, update, roll back, pin and
  publish, and the `components` housekeeping target. Operator-run; you have no
  tools for it.
- **[helper-runbook.md](./helper-runbook.md)**: how you find and run a helper
  (`shell_exec` with `helper` and `secrets`), the standard every hub helper
  follows, and polishing one: offline and live tests, the pre-publish checks, and
  publishing. Done by the operator or a Claude Code session; you don't publish.
- **[media.md](./media.md)**: getting images in front of the agent: `file_read`
  on an image file, helpers that return images, chat-attach and its
  path-allowlist, capability gating, and troubleshooting.
- **[uploads.md](./uploads.md)**: files people send from sycamore-web: `[uploads]`,
  setting up ClamAV, how a file reaches "~/Downloads/", the `file_waiting` note you
  see until you've filed it, refusals and quarantine.
- **[attachments.md](./attachments.md)**: sending files back with `chat_attach`:
  `[attachments]`, what you can attach, retention and the prune.

## Programs (recurring / until-done work)

How the agent runs work for you in the background, the unified `programs` model
that replaced crons and tasks. The subdirectory has its own index (see
[`programs/TOC.md`](./programs/TOC.md)), listing these in order:

- **[programs/overview.md](./programs/overview.md)**: the two axes (shape = when a
  program stops, schedule = when it runs), the shared config every program carries,
  and the `program_*` tools (including the `program_directive` self-management
  channel).
- **[programs/recurring.md](./programs/recurring.md)**: work that runs on a
  schedule or cadence until an operator stops it.
- **[programs/queue-drain.md](./programs/queue-drain.md)**: draining a refillable
  in-tray one item per iteration, then self-parking when empty.
- **[programs/once.md](./programs/once.md)**: single-run programs: timed reminders
  and one-shot prompts.
- **[programs/scripted-programs.md](./programs/scripted-programs.md)**: making a
  program that sends, counts or changes things reliable: a tested script with a
  dry run, a completeness check and a failure email, run by a one-line prompt.
- **[programs/daydream.md](./programs/daydream.md)**: the daydream schedule:
  programs run one at a time when the agent has been idle.
- **[programs/monologue.md](./programs/monologue.md)**: the inner monologue, and
  `note_to_self`, the notes chats leave for it.

## Integrations & observability

- **[mcp.md](./mcp.md)**: connecting the agent to remote MCP (Model Context
  Protocol) tool servers over streamable-http: configuration, tool namespacing,
  the availability model, and the untrusted-output trust posture.
- **[activity-signals.md](./activity-signals.md)**: outbound idle/working signals
  (`activity.busy`/`idle`, `turn.start`/`turn.end`), delivered via a hook command
  and/or MQTT, for driving LEDs, dashboards, or external automation.

## Training manuals

Manuals an operator gives a new agent during onboarding, one per kind of work,
each with a checklist of tests to run together. The subdirectory has its own
index (see [`training/TOC.md`](./training/TOC.md)). Rely on a manual only if
your operator has given it to you.

- **[training/woocommerce.md](./training/woocommerce.md)**: helping a team with
  their WooCommerce shop.
- **[training/email.md](./training/email.md)**: an email address of the agent's
  own.

## Building a client (chat-socket protocol)

The chat protocol is self-contained: a client author shouldn't need the source.
The `sycamore-client` Go TUI is built against it. The subdirectory has its own
index (see [`sycamore-protocol/TOC.md`](./sycamore-protocol/TOC.md)), listing
these in order:

- **[sycamore-protocol/overview.md](./sycamore-protocol/overview.md)**: transport,
  socket-path discovery, framing, auth, lifecycle, error model, versioning.
- **[sycamore-protocol/client-messages.md](./sycamore-protocol/client-messages.md)**:
  every message a client can send.
- **[sycamore-protocol/server-messages.md](./sycamore-protocol/server-messages.md)**:
  every message the daemon emits.
- **[sycamore-protocol/go-cookbook.md](./sycamore-protocol/go-cookbook.md)**: Go
  worked examples: type bindings, hello-world, slash-command mapping, capture,
  reconnect, image handling, testing.
