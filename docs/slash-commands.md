# Slash commands

Inside a conversation you can steer the session with **slash commands**: short
`/verb` lines that never go to the model. They control the conversation
itself (which model it uses, when to start fresh, what it's called) and a couple
of maintenance and debugging actions.

A slash command is intercepted **before the turn reaches the model**. The LLM
never sees it, and there's no token cost. The client you're typing into (the
TUI or the web UI) spots the leading `/` and sends the daemon a
typed message instead of a chat turn. The daemon runs it and replies straight
back. That's the whole point: `/new` really starts a new conversation, it
doesn't _ask_ the agent to pretend to.

The daemon itself has no notion of slash commands. Each client maps `/verb` onto
the protocol, so the exact set can differ a little between clients. This page
describes the conventional set. Each client says which of them it supports. A
client that doesn't recognise a `/` line may send it to the model as ordinary
text.

> **Not the same as the `sycamore` CLI.** These `/`-commands are typed _into a
> conversation_ (in the TUI or the web UI). The
> operator admin commands you run in a shell (`sycamore program list`,
> `sycamore housekeeping`) are a separate surface, documented in
> [`cli.md`](./cli.md). This page is only about the in-conversation
> `/`-commands.

## The grammar

```
/verb [argument ...]
```

- The line must **start with `/`** (after trimming surrounding whitespace).
- The **verb is case-insensitive** (`/Info` == `/info`); **arguments keep their
  case** (model aliases and conversation titles are passed through verbatim).
- Arguments are split on whitespace and, where a command takes free text (a
  title, a `provider/model` string), re-joined, so `/rename Holiday planning`
  sets the title to `Holiday planning`.

## The commands

| Command    | Usage                                   | What it does                                           |
| ---------- | --------------------------------------- | ------------------------------------------------------ |
| `/help`    | `/help`                                 | List the commands available                            |
| `/info`    | `/info`                                 | Show the current conversation's details                |
| `/new`     | `/new`                                  | Wrap up the current conversation and start a fresh one |
| `/park`    | `/park`                                 | Fold this conversation into memory, leaving it open    |
| `/model`   | `/model [alias-or-provider/model]`      | Show the conversation's model, or switch it            |
| `/models`  | `/models`                               | List the configured aliases and what they resolve to   |
| `/rename`  | `/rename [title]`                       | Rename the conversation (no title ⇒ auto-summarise)    |
| `/dream`   | `/dream`                                | Run global memory consolidation now                    |
| `/capture` | `/capture [on\|off\|flush\|status]`     | Toggle on-disk capture of LLM requests/responses       |
| `/setup`   | `/setup <helper> [form] [name=value …]` | Open a helper's setup form, such as its credentials    |
| `/quit`    | `/quit` (also `/exit`, `/q`)            | Leave the chat REPL                                    |

The first seven are about your own conversation. The last three are
maintenance, debugging and the REPL session (see
[Who can run what](#who-can-run-what)).

## What each one does

### `/help`

Lists the available commands. Each entry shows its usage and a one-line
description.

### `/info`

Reports the current conversation's state without changing anything:

- conversation id and title;
- the **model alias** and the concrete `provider/model` it resolves to;
- the number of completed turns;
- an **estimated token size** of the live (un-consolidated) conversation, next to
  the consolidation threshold, so you can see how close it is to a memory
  consolidation sweep;
- the active **locale** and which rung of the locale chain it came from
  (conversation / global / host / fallback).

If there's no active conversation yet, `/info` still works and reports empty
values plus the configured threshold and locale.

### `/new`

Opens a fresh conversation at once. The one you're leaving (the one your client
names, or else your most recent chat-socket conversation, never one from another
surface) is then folded into memory in the background, so nothing said in it is
lost and the new conversation's memory soon includes it. Your client may show a
brief "folding conversation into memory…" note when that starts. A fold that
fails is logged, and the nightly dream folds the conversation later.

The old conversation isn't closed. It stays in your client's conversation list
and you can switch back into it. To close one for good, use the client's delete
action (the `finalize` message) or `sycamore conversation close`.

### `/park`

Does the same **consolidation pass** as `/new` on the conversation you're in,
and then stops. No new conversation is started, and you carry on where you are.

This is the command for the end of a working session on a thread you're not
finished with. `/new` is the right verb when you're moving on; `/park` is the
right one when you're setting something aside. The turns above the memory
watermark get folded into short-term memory, which means the next dream can pick
them up, and it means they're no longer taking up room in the live conversation.
That last part is the trade: park a thread and its recent detail lives in memory
rather than in the context window, which is exactly what you want when you're
done for the day and not what you want mid-task.

If nothing has happened since the last consolidation, `/park` says so and does
nothing. If the consolidation pass itself fails, you get an error rather than a
quiet "nothing to do", because the whole reason to type `/park` is to be told the
content is safely in memory.

A parked conversation is still a normal, active conversation. Send it another
message and it carries on, with the parked material now reaching the model
through memory instead of the live history.

### `/model` and `/models`

`/models` lists every alias from your `[aliases.*]` configuration alongside the
`provider/model` it points at, marking the one the current conversation is on.

`/model` with **no argument** shows just the current conversation's alias and its
resolved target. `/model <something>` **switches** the model for _this
conversation only_ (it doesn't change any default). The argument can be:

- a **configured alias** (e.g. `/model sonnet`), or
- a direct **`provider/model`** string (e.g. `/model anthropic/claude-sonnet-4-6`).
  The provider half must be a configured provider.

An unknown alias is rejected with a message pointing you at `/models`. A
`provider/model` whose provider isn't configured is rejected too. See
[`configuration-reference.md`](./configuration-reference.md) for how aliases
and providers are defined.

### `/rename`

`/rename Some title` sets the conversation title explicitly. `/rename` with **no
argument** asks the agent to generate a short title from the conversation so far
(an auto-summary). Useful for tidying up a thread that started as
`New conversation`.

### `/setup`

`/setup wordpress-content site=larkspur` opens the `wordpress-content` helper's
setup form, with its `site` param filled in, straight away: the agent isn't
asked to open it. Name the form when a helper has several
(`/setup <helper> <form> …`). Secret fields go straight into the secret store,
and the agent hears what was stored once you submit. `sycamore components
install` and `sycamore helpers validate` print the exact line for each form.
Only in a client that shows forms. See [forms.md](./forms.md).

### `/dream`: operator-scoped

Runs a **dream** immediately: the memory-consolidation pass that folds
short-term memory into long-term, updates core memory and contact bios, and
regenerates headlines. This is the same job the nightly `sycamore-dream.timer`
runs on a schedule (see [`installation.md`](./installation.md) and
[`housekeeping.md`](./housekeeping.md)).

It is **global**: it operates on the whole agent's memory, not just your
conversation, which is why it isn't a self-scoped, per-contact command. A manual
`/dream` and the scheduled one share a lock, so they can't run over each other.

Only the logins listed in `[chat] operators` can run it (see
[`configuration-reference.md`](./configuration-reference.md)). Anyone else gets
"Dreaming is operator-only". With the list unset, nobody can, and the operator
runs `sycamore memory dream` from the shell.

### `/capture`: for debugging

Records the **exact JSON request** sent to the provider and the **response**
received, to capture files on disk: the tool for diagnosing prompt assembly
(what memory blocks were injected, what the compression sweep produced, what the
model actually replied). Capture is **per-connection** state, not conversation
state, and starts **off**.

- `/capture on`: start writing a request/response pair per turn.
- `/capture off`: stop writing.
- `/capture flush`: delete the capture files written so far.
- `/capture status` (or plain `/capture`): report whether capture is on, how
  many files exist, and the capture **directory** (so you know where to look).

### `/quit`

Exits a terminal client, in clients that have it. It's a property of the
terminal session only. It doesn't stop the daemon or end the conversation, which
remains available next time you connect.

## Who can run what

Every slash command arrives over the chat socket, whether you're in the TUI, the
web UI. The socket is trusted by the OS (the connecting peer's
identity is checked via `SO_PEERCRED`). Anyone who can connect gets the
self-scoped commands, which only touch the caller's own conversations. `/dream`
also needs the caller's login in `[chat] operators`.

## Next reads

- [`configuration-reference.md`](./configuration-reference.md): defining
  the `[aliases.*]` that `/model` and `/models` operate on.
- [`housekeeping.md`](./housekeeping.md): what `/dream` and the scheduled memory
  passes actually do.
- [`sycamore-protocol/go-cookbook.md`](./sycamore-protocol/go-cookbook.md):
  for client authors: how a chat client maps `/`-input onto the protocol.
