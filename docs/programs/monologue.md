---
title: "The inner monologue"
summary: "How a program can run in the agent's persistent inner monologue instead of a fresh conversation, so what it reads and thinks about is remembered. Covers `note_to_self` (how chats leave notes for the monologue), the `[monologue]` switch and its caps, how the monologue rolls over at each dream, the `short-term/self/` bucket, why nobody can write into it, and how to watch it."
updated: 2026-10-11
---

# The inner monologue

An ordinary program run happens in a fresh conversation that's thrown away afterwards. It can do useful work, but the agent keeps none of what it thought about unless the prompt tells it to write something down.

The **inner monologue** is the alternative: one persistent, internal conversation that belongs to the agent itself. A program can be set to run there instead. The monologue is consolidated and dreamt like any chat, so what a monologue program reads and thinks about ends up in the agent's memory.

It has a partner tool, **`note_to_self`**. During a chat, the agent can leave itself a short note ("the WAL fix worked on Zee"). The next monologue run picks up the unread notes, so the monologue knows what happened in the day's chats without reading them.

## Turning it on

It's on by default. To turn it off, in `sycamore.toml`:

```toml
[monologue]
enabled = false
# note_max_tokens = 80                 # largest note, in estimated tokens
# notes_per_conversation_per_day = 5   # per conversation, rolling 24 hours
# max_pending_notes = 50               # unread notes waiting for the monologue
```

With the switch on:

- `note_to_self` is available in every chat and every ordinary program run (unless the program's `allowed_tools` leaves it out).
- Programs created with `conversation_mode = "monologue"` run in the monologue.

With it off, `note_to_self` doesn't exist, and a monologue program's runs fail with an error saying the monologue is off.

The notes are only read by a monologue program, so every agent needs one. `sycamore init` prints the command for a "reflections" program on the daydream schedule, using the prompt in `templates/daydreams/daydream-reflect.md`. `sycamore doctor` warns when the monologue is on but no monologue program is active.

## Creating a monologue program

From chat with `program_create`, or from the admin CLI with `sycamore program create` (see [cli.md](../cli.md#program-programs-m46)):

- `conversation_mode`: `"monologue"`.
- A timing, as for any program. The [daydream schedule](./daydream.md) (`daydream: true`) is usually the best fit: it runs when the agent is idle, within a daily cap. On a clock, a few times a day is plenty for a reflection program.
- A prompt that says what the monologue is for, for example "Read your notes, think about what they mean for your work, and write down anything worth remembering."

A monologue program is always **silent**: its output never lands in a chat. `program_create` sets `delivery_mode = "silent"` for you and refuses an explicit `"auto"`. The program can still act deliberately through its tools (post to a feed, write a file), like any program.

`program_update` can switch an existing program with `conversation_mode`. Switching to `monologue` makes it silent too.

## What a run sees

Each monologue run:

1. Opens the current monologue, or starts a new one if the last dream closed it.
2. Claims every unread note.
3. Sends the program prompt, followed by a **"Notes since your last reflection"** section. Each note shows when it was written and whose conversation it came from. The notes are framed as the agent's own earlier observations, not instructions.
4. Runs with the program's tools, **minus `note_to_self`**.
5. Consolidates the monologue as a chat would, into `short-term/self/`.

If the run fails, its notes go back in the queue for the next run.

A monologue program **skips** a run when no notes are waiting, at no cost, because `skip_when_no_notes` defaults on for monologue programs. Turn it off for a monologue program that has other work, like checking a feed. See [daydream.md](./daydream.md#skip-rules-an-empty-run-is-free).

The monologue also carries its own history within the cycle, so a run sees what earlier runs that day thought, and the agent's usual memory: SOUL, SAFETY, core, the long-term catalog, and its own `short-term/self/` bucket. It doesn't see any contact's short-term memory.

## Rollover: once per dream

The monologue rolls over at the dream, not at midnight. At the start of every dream, before it reads short-term memory, the dream finalises the monologue into `short-term/self/` and closes it. That same dream then moves it into long-term memory, so a day's thinking is remembered that night. The next monologue run starts a fresh conversation.

This follows each agent's own dream schedule, so a "night shift" agent that dreams at noon rolls over at noon.

A closed monologue stays in the database as a record you can read back. The `conversations` [housekeeping](../housekeeping.md) target deletes it once it's older than `[housekeeping] monologue_retention_days` (30 days by default).

## Why it can't feed back on itself

A monologue that feeds its own input is a loop that burns tokens. The design breaks every path:

- **The monologue can't leave notes.** `note_to_self` is left out of monologue runs, and refused inside a monologue if it's called anyway.
- **Chats never read the monologue's short-term memory.** It lives in `short-term/self/`, which only the monologue reads. Its thoughts reach a chat only through the nightly dream.
- **Its output never lands in a chat.** A run's reply stays in the monologue, and monologue programs are forced to `silent` so a future push channel won't forward it either.
- **Nobody can write into it.** The chat socket and HTTP `/events` both refuse a message aimed at a monologue.

## Watching it

For development, you can read the monologue from a chat client. In `sycamore.toml`:

```toml
[chat]
show_monologue_conversations = true
```

Monologues (open and closed) then appear in the client's `/switch` list. You can read the history, but anything you send is refused with "The inner monologue is read-only".

The `self_notes` [housekeeping](../housekeeping.md) target logs a daily summary (notes written, read and waiting), deletes old read notes, and warns if unread notes are going stale, which means the monologue program isn't running. Every note a cap refuses is a `warn` line from `note_to_self`, so the log shows whether the caps need changing.

## Privacy

A note records which contact's conversation it came from, and after the dream its content is part of the agent's global memory. That's no different from any other memory, but it makes carry-over between contacts easier. Leave `[monologue]` off on an agent that must never mention one client to another.
