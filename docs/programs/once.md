---
title: Once programs
summary: The `once` program shape: a program that runs a single iteration and then completes for good. Covers its two everyday uses (timed reminders and one-shot prompts), how it terminates, and what happens to it afterwards.
updated: 2026-10-11
---

# Once programs

`once` is the "**do this a single time, then you're done**" shape. It runs one
iteration and moves to `completed`, a terminal state it never leaves.
It's the default shape when you create a program with a `run_at` instant
(`schedule`, `cadence_seconds` and `daydream` default to `recurring`). Read
[overview.md](./overview.md) first for the shape-vs-schedule model.

There are two everyday uses:

- **Timed reminders.** A `run_at` in the future plus a prompt that messages you:
  _"Email me at 21:00 to remind me my favourite TV programme is about to
  start."_ The program wakes once at the appointed time, sends the message, and
  completes. This is the direct replacement for what a one-shot reminder cron used
  to be.
- **One-shot prompts.** A single deferred piece of work you want run once (draft
  a reply, run a check, produce a summary) without it ever recurring. Give it a
  `run_at` of now to run it straight away, or a later one to defer it.

## How it terminates

A `once` program is terminal by construction: after its single run the executor
moves it to `completed` regardless of whether the run reported success. There's
no second iteration and no `program_directive` needed to end it (that's for the
open-ended shapes). If the run **failed**, that shows in its run history and its
`last_status`. The program is still done, because "once" means once.

The one exception is the tool-round cap. A run that hits `max_tool_rounds`
before it finishes leaves the program `blocked`, not `completed`, so you can
raise the cap and `program_resume` it. Its `run_at` has passed by then, so it
runs again on the next scheduler tick.

A `once` program whose skip rule fires (see
[daydream.md](./daydream.md#skip-rules-an-empty-run-is-free)) also completes,
without running, because its one moment has passed.

## What happens to it afterwards

A completed `once` program becomes a **terminal** row.

- It **stays in the database** as history. You can still `program_show` it, and it
  appears in `program_list` only when you pass `include_terminal` (a default
  listing hides it).
- It **never runs again**, and can't be resumed or updated (terminal programs are
  frozen).
- It is **reaped over time by housekeeping, if the operator has enabled it.** The
  `programs` housekeeping target ([housekeeping.md](../housekeeping.md)) deletes
  terminal programs (and their run history) once they age past a retention window
  (default 30 days). So a node that leans on one-shot reminders doesn't accumulate
  them forever. It's **opt-in** (the operator adds `programs` to
  `[housekeeping].targets`). Until then, terminal rows persist, hidden from
  default listings, and the only removal path is the operator-only
  `sycamore program delete <id>` (see [cli.md](../cli.md)). The separate
  per-iteration conversation each run created is reaped by the `conversations`
  target.

> **The reaper is DB-only and never touches a program's `workspace_path`.**
> A program's workspace is often a live **project directory** (in the
> `queue_drain` pattern it holds the queue and state), so housekeeping deletes the
> _program row_, never the files it worked on. Reclaiming a workspace is always a
> deliberate operator action, never a side effect of cleanup.

See [overview.md](./overview.md) for the full tool and lifecycle reference, and
[recurring.md](./recurring.md) for the shape to use when the work should repeat
rather than run once.
