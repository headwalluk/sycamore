---
title: Queue-drain programs
summary: The `queue_drain` program shape: a program that works through a refillable queue one iteration at a time and parks itself when the queue is empty. Covers the "delegated in-tray" model, how the self-park / resume cycle works, where the queue and state live, and why the per-iteration bound is a spend lever.
updated: 2026-10-11
---

# Queue-drain programs

`queue_drain` is the "**work through this in-tray until it's empty, then wait for
more**" shape. Each iteration claims one unit of work off a queue the program
owns, does it, and finishes. The scheduler runs the next iteration on the
program's timing. When an iteration finds the queue **empty**, it parks the
program itself (status `paused`) instead of burning iterations on nothing. Add
more to the queue and resume it, and it drains again.

Read [overview.md](./overview.md) first for the shape-vs-schedule model. Unlike
`recurring` and `once`, `queue_drain` is **never** a default. You always set
`shape: "queue_drain"` explicitly on `program_create`.

## The mental model: a delegated in-tray

The reason this shape earns its own page is the workflow it unlocks. It behaves
like **delegating a job to a member of staff and loading their in-tray**:

1. An ad-hoc piece of work produces a **queue** of similar items: a list of
   files to review, repositories to audit, addresses to contact, records to
   reconcile.
2. A `queue_drain` program is pointed at that queue with a prompt describing _how
   to process one item_.
3. Each iteration takes the next item, does the work, and stops. The program
   drains the queue at its own pace and **parks itself when the tray is empty**.
4. Later, top the queue back up and `program_resume` it. The same "member of
   staff" picks the tray back up and keeps going.

One prompt, written once, applied to a refillable pile of like work. That's the
shape's whole point.

## How the self-park / resume cycle works

The park is driven by the program itself, not by any queue-aware machinery in the
scheduler. Sycamore has no built-in notion of _what_ your queue is. It's just
files or rows your prompt reads. So the contract is:

- Each iteration's prompt checks the queue, claims one item, and processes it.
- When an iteration finds **nothing left to claim**, it calls
  [`program_directive`](./overview.md#program_directive-a-run-steering-itself)
  with `is_pause_requested: true`. The harness parks the program (status
  `paused`) after that run.
- To restart it once the queue has more work, an operator or the agent calls
  `program_resume` (or `sycamore program resume`). It won't un-park on its own.

Because the queue lives outside Sycamore, **keep the prompt's "am I empty?" check
honest**. An iteration that can't find work but doesn't request a pause will
just keep running on schedule against an empty tray.

## Where the queue and state live

Keep the queue and any progress markers in a directory of their own, not in the
program's prompt (which is fixed text carried into context every iteration).
Record that directory as the program's **`workspace_path`**, but **also name it
by its full path in the prompt**. Today a run isn't told its workspace, and
relative paths resolve from the home directory (see the overview).

For anything beyond a trivial list, hold the queue as **state in SQLite** via a
`sqlite3` call from `shell_exec`, rather than hand-editing a JSON or text file
each iteration. A claim-and-process step wrapped in a transaction
(`claim the next pending row → mark it in-progress → process → mark done`) is
atomic: an iteration that dies partway can't leave a half-written queue behind,
and two runs can't grab the same item. This pairs naturally with the shape's
one-item-per-iteration rhythm.

If the same project also needs _other_ background work (a periodic housekeeping
pass, say), resist the urge to add a **second** program pointed at this
workspace: the scheduler serialises a program against itself but not against
other programs, so two programs on one project can run concurrently and race over
these files. Fold the extra work into this program as another iteration mode, or
coordinate strictly through the SQLite transactions above. See
[overview.md](./overview.md#one-program-per-project-or-several) for the full
reasoning.

## The per-iteration bound is a spend lever

Each iteration does a **bounded** amount of work (claim one item, process it,
exit), so the cost of draining a queue is roughly (items × per-iteration cost),
and each iteration is individually capped by `max_tool_rounds`. That bound is the point: a large queue drains predictably
across many small, individually-capped runs instead of one unbounded marathon,
and you can watch the spend accrue and pause at any time. Size `max_tool_rounds`
to what processing **one** item actually needs (see the overview).

## Managing one

- **`program_list`** shows an active drainer; a parked one is `paused` (still
  non-terminal, waiting for a refill, not finished).
- **`program_resume`** restarts a parked drainer after you top up the queue.
- **`program_cancel`** ends it for good when the job is truly over.

See [overview.md](./overview.md) for the full tool and lifecycle reference.
