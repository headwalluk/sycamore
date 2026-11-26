---
title: "Programs: the recurring / until-done work model"
summary: "How Sycamore runs work for you in the background: the unified `programs` model that replaced crons and tasks. Explains the two independent axes (shape = when it stops, schedule = when it runs), the shared configuration every program carries, the agent-facing `program_*` tools that create and steer them, and where to read next for each shape."
updated: 2026-10-11
---

# Programs: the recurring / until-done work model

A **program** is a prompt Sycamore runs for you in the background, in its own
conversation, on its own model. It replaced what used to be two separate things
("crons" and "tasks"). One program = one standing instruction
the agent picks up and acts on, iteration after iteration, until it's told to
stop or decides it's done.

Every program is defined by the same few pieces: a **name**, a **prompt** (the
text injected into the program's conversation on every run, a message your
future-self reads each iteration), a **model** to run on, a **timing**, and a
**shape**. The two that people conflate are timing and shape, so pin them down
first. They are **independent axes** and you set them separately.

## The two axes: shape and schedule

**Shape** is the _termination contract_: when does this program stop?

| Shape         | Stops when…                                                                      | Read                               |
| ------------- | -------------------------------------------------------------------------------- | ---------------------------------- |
| `recurring`   | never on its own, until an operator pauses or cancels it                         | [recurring.md](./recurring.md)     |
| `queue_drain` | it works through a refillable queue and **parks itself** when the queue is empty | [queue-drain.md](./queue-drain.md) |
| `once`        | after a **single** iteration; then it's `completed` for good                     | [once.md](./once.md)               |

**Schedule** is the _firing contract_: when does the next iteration start? You
give exactly one of four timings when you create a program:

| Timing (`program_create` arg)            | Kind of clock                                                                                                                                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `schedule` (crontab, e.g. `0 7 * * 1-5`) | **Wall-clock.** Anchored to the clock, so an overrun skips the missed mark. "Every weekday at 7am."                                                                                                                |
| `cadence_seconds` (e.g. `3600`)          | **Finish-to-start.** The first run is immediate (and so is the first after a resume); after that it waits N seconds _after_ each run finishes, so two runs never overlap. "Keep checking, ~hourly, never pile up." |
| `run_at` (an ISO-8601 instant)           | **A single instant.** Fires once at that time. "Remind me at 18:30."                                                                                                                                               |
| `daydream: true`                         | **No clock.** The daydream timer runs it when the agent has been idle for a while. "Reflect on your notes when you're free."                                                                                       |

Daydreams are for non-urgent work, and have their own page: [daydream.md](./daydream.md).

The two axes are genuinely orthogonal, and the code even has a `once` _shape_ and
a `once` _schedule-kind_ that mean different things. Don't confuse them. The
shape says whether the program ever runs again. The schedule says _when_ the next
run is.

### Shape defaults from the timing, but override it when you mean to

`program_create` picks a **default shape from the timing**: a `run_at` program
defaults to `once` (run once, then done), everything else defaults to
`recurring`. `queue_drain` is never a default. You always ask for it explicitly,
because "drain a queue then park" is a deliberate choice, not something inferable
from the clock.

Quick decision guide:

- **"Do this once, now or at a set time"** → `once`.
- **"Keep at this until it's done"** → `recurring`, with a run that declares
  the program complete when the work is finished (see below).
- **"Keep doing this until I say stop"** → `recurring`.
- **"Work through this in-tray until it's empty, then wait for more"** →
  `queue_drain`.

## Shared configuration

Every shape carries the same knobs on `program_create` (only `name` and `prompt`
are required). The prompt is capped at 4,096 bytes, because every run carries it
into the model's context. A `schedule` or `cadence_seconds` faster than once a
minute is refused.

- **`model_alias`**: which model each run uses. Defaults to the `fast` alias.
  Pick a stronger one only when judgement is genuinely required. Every run
  costs tokens.
- **`delivery_mode`**: `auto` (default) says the run's assistant text reply _is_
  the deliverable (a digest or a reminder). `silent` says the run's **tool
  calls** (sending email, writing a file) are the deliverable. **Today the
  setting is stored but nothing acts on it.** Either way the reply stays in the
  program's own conversation, where nobody reads it. (Program replies were never
  forwarded, and since WhatsApp was removed nothing forwards anything.) Until a
  push channel lands, have the program's prompt _send_ its own output with a
  tool call (an email helper, say) for anything you need to arrive.
- **`conversation_mode`**: `ephemeral` (default) runs each iteration in a fresh
  conversation that's thrown away. `monologue` runs it in the agent's persistent
  inner monologue, which reads the notes chats leave with `note_to_self` and is
  remembered like a chat. A monologue program is always `silent`. Needs
  `[monologue] enabled = true`. See [monologue.md](./monologue.md).
- **`skip_when_no_notes`**: skip a run at no cost when there are no unread
  `note_to_self` notes. On by default for monologue programs, off otherwise,
  and it applies to every schedule. See [daydream.md](./daydream.md#skip-rules-an-empty-run-is-free).
- **`max_iteration_seconds`**: meant as a per-run wall-clock timeout (default
  `600`). **It's stored and shown, but the runner doesn't enforce it yet**, so
  a run is bounded only by `max_tool_rounds`.
- **`max_tool_rounds`**: how many tool-use rounds one iteration may take before
  it's force-terminated (default `50`). Anything above the ceiling of `250` is
  quietly lowered to `250`. An iteration that hits the cap is auto-**blocked**
  (it couldn't finish in budget), and a notice lands in the owner's most recent
  active conversation. Size this to the work. Raise it for compute-heavy
  programs (codebase analysis), but don't inflate it as a matter of course.
- **`allowed_tools`**: optional restriction on which tools each run may call.
  Omit to use the global enabled set, minus the tools that create or re-arm
  programs (`program_create`, `program_update`, `program_pause`,
  `program_resume`, `program_cancel`). That stops a program copying itself.
  List one of them here explicitly if a program really must manage others.
  `program_directive` is always added.
- **`workspace_path`**: an absolute directory the program keeps its state in
  (queue files, last-digest markers, findings). **Today it's a label only.** It's
  stored, shown and protected from housekeeping, but a run isn't told about it:
  relative file paths resolve from the home directory and `shell_exec` starts in
  the daemon's working directory. Name files by their full path in the prompt.
- **`timezone`**: the IANA zone for a `schedule` (cron) program. Defaults to the
  host's timezone, falling back to UTC. Ignored for every other timing.

## One program per project, or several?

When you're building a project that needs several kinds of background work (say
a daily housekeeping pass _and_ an hourly queue-drain over the same files),
**prefer a single program that runs the project in different modes**, over one
program per workflow. Let each iteration ask the project "what kind of pass is
this?" and run exactly one: a housekeeping pass, or a work-unit pass, or nothing.

The reason is concurrency. The scheduler guarantees a **program never overlaps
itself** (one in-flight iteration per program), but it does **not** serialise
_different_ programs against each other. Two programs are dispatched concurrently
(up to the node's concurrency cap). So two programs pointed at the same project
can run _at the same time_, and if both mutate the same files the result is a
race that's miserable to debug. Folding the work into one program makes the
program the project's single-threaded worker and each iteration a single
transaction. That's the safe pattern, guaranteed by the engine rather than by
being careful.

Multiple programs on one project are **fine** when their state is genuinely
independent, or when shared state lives in **SQLite** and every iteration
mutates it inside a transaction (let the database be the mutex). The pattern to
avoid is several programs on different schedules editing the same plain files.
This is guidance, not a restriction. Nothing stops you creating as many programs
as you like.

## The tools

Programs are created and steered from chat with the `program_*` tools. They act
on the **calling principal's own** programs (`program_list` can also
show other principals' with `include_all_principals`).

| Tool                | What it does                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------- |
| `program_create`    | Create a program (exactly one of `schedule` / `cadence_seconds` / `run_at` / `daydream`).                     |
| `program_list`      | List your programs. Terminal ones (completed/cancelled/failed) are hidden unless you pass `include_terminal`. |
| `program_show`      | Full detail on one program.                                                                                   |
| `program_update`    | Change a program's configuration (prompt, model, timing, caps). Terminal programs can't be updated.           |
| `program_pause`     | Park a program. The scheduler skips it until resumed.                                                         |
| `program_resume`    | Un-park a paused or blocked program.                                                                          |
| `program_cancel`    | Terminate a program for good (terminal: the row stays for history but never runs again).                      |
| `program_directive` | **From inside a running iteration only.** The self-management channel (see below).                            |

### Times in the results

Every time the tools return comes three ways: UTC (`last_run_at`), the host's local time (`last_run_local: "Thu 2026-10-15 09:58 BST"`) and relative to the call (`last_run_relative: "1 minute ago"`). `as_of` is the local time of the call, so a result read later in the conversation can be dated. The UTC field is the stored value; the other two are there so the agent doesn't have to do time-zone arithmetic, which models get wrong.

A next run in the past reads `running now` while a run is in progress, `due now` for up to two minutes while the scheduler picks it up, and `overdue by 6 minutes` after that. `program_list` and `program_show` also give `running_since` while a run is in progress. `sycamore program list` and `show` use the same wording.

### `program_directive`: a run steering itself

`program_directive` is the one program tool a run calls _about itself_, near the
end of an iteration, to steer the next one. It's applied deterministically by the
harness after the run and can only ever affect **this** program:

- **`has_completed`**: declare an until-done program finished. Moves it to
  `completed` (terminal). This is how a `recurring`/`cadence` program ends itself
  the moment its work is genuinely done, without waiting for an operator.
- **`is_pause_requested`**: park the program (status `paused`) until an operator
  resumes it. This is exactly how a `queue_drain` program parks itself when its
  queue is empty.
- **`next_model`**: run subsequent iterations on a different alias (e.g. escalate
  to a stronger model after a failure).
- **`next_interval_seconds`**: a **one-off** override of the gap before the next
  run only (at least `60`). It doesn't change the program's configured timing. A daydream program
  ignores it (logged), since it would let the program run outside the daydream
  conditions.
- **`vars`**: a small control-scratch object (a retry count, a phase marker),
  merged into the program's stored `vars`. **Nothing shows it to the next run
  yet.** Only `sycamore program show` displays it. Until that changes, keep
  anything the next run needs in a file.

## Lifecycle and the operator's view

A program's status moves through `active` → (`paused` / `blocked`) →
`completed` / `cancelled` / `failed`. The last three are **terminal**: the row
stays for history but never runs again without operator action, and it's hidden
from a default `program_list`. A failed _run_ doesn't change the program's
status, with two exceptions: a `once` program completes whatever the outcome,
and a run that hits the tool-round cap blocks the program. Otherwise the failure
is recorded in its run history and the program is rescheduled as normal. A reply
cut off at the model's output limit counts as a failed run.

Operators manage programs from outside chat with the `sycamore program …` admin
CLI (`list`, `show`, `runs`, `create`, `update`, `pause`, `resume`, `cancel` and
`delete`). `create` and `update` can read the prompt from a file (`--prompt-file`),
so a prompt you wrote reaches the program word for word, rather than through the agent.
**Pass `--owner <principal>` to `create` if you chat as someone other than the
operator.** Without it the CLI uses the operator principal: the first real user
principal created, never the `Developer` seed unless no other exists. The agent's `program_*` tools only see their own principal's
programs, so a program owned by the wrong principal is invisible to it in chat.
`update` can't change the owner, so get it right first time.
Terminal rows are removed two ways: on demand with `sycamore program delete`, or
over time by the opt-in **`programs` housekeeping target**, which reaps terminal
programs (and their run history) once they age past a retention window. See
[housekeeping.md](../housekeeping.md). Neither ever touches a program's
`workspace_path`. For the full CLI surface see [cli.md](../cli.md).
