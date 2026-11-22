---
title: Recurring programs
summary: The `recurring` program shape: work that runs on a schedule, a cadence or the daydream timer until an operator stops it. Covers when to reach for it, the schedule-vs-cadence choice, getting its output to you, and how a recurring program can still declare itself finished.
updated: 2026-10-11
---

# Recurring programs

`recurring` is the "**keep doing this until I say stop**" shape. It runs on its
timing (a wall-clock `schedule`, a finish-to-start `cadence_seconds`, or the
[daydream](./daydream.md) timer) and **never terminates on its own**. It's the default shape for any program created
with a `schedule`, `cadence_seconds` or `daydream: true` (only a `run_at` program
defaults to `once`). Read [overview.md](./overview.md) first for the shape-vs-schedule model.

Reach for it when the work has no completion condition, a standing instruction
that should run indefinitely:

- a morning digest (`schedule = "0 7 * * 1-5"`) whose prompt ends by emailing it
  to you
- a periodic inbox or feed check that only emails you when something's worth
  surfacing (`cadence_seconds`, `delivery_mode = "silent"`, with a conditional
  call to an email helper)
- an hourly health or backup check that acts on findings rather than reporting

## Schedule or cadence?

Both make a program recurring. They're different clocks (full detail in the
overview):

- **`schedule`** (crontab) is anchored to the wall clock: "every weekday at 7am".
  If a run overruns its mark, the missed mark is skipped, not queued.
- **`cadence_seconds`** waits N seconds _after each run finishes_ before starting
  the next, so two runs can never overlap: "keep checking, roughly hourly, but
  never pile up". Use this when a run's own duration varies and you care more
  about not overlapping than about hitting a precise clock time.

## Delivery

**Nothing forwards a program's reply to you yet.** `delivery_mode` is stored,
but nothing acts on it (see the overview), so drive delivery from the prompt:

- For a digest, write a prompt that **sends its own output**, for example by
  ending with a call to an email helper.
- For a check that only matters when it finds something, have the prompt send a
  message only on a finding. Set `delivery_mode = "silent"` to record that the
  side effects are the deliverable.

If the program sends a report, adds anything up or changes data, put the work
in a tested script and have the prompt run it: see
[scripted-programs.md](./scripted-programs.md).

## A recurring program can still finish itself

"Recurring" means it won't stop on a timer. But a run can still decide the job
is genuinely over and end the program by calling `program_directive` with
`has_completed: true`. That moves it to `completed` (terminal). Use this for
"run every hour _until the condition is met_, then stop". The shape is
recurring, but the program retires itself the moment its own success condition
holds, without waiting for an operator.

## Stopping one

A recurring program runs until you intervene:

- **Pause** it (`program_pause`, or `sycamore program pause`) to park it
  temporarily. **Resume** to bring it back.
- **Cancel** it (`program_cancel`, or `sycamore program cancel`) to end it for
  good.

See [overview.md](./overview.md) for the full tool and lifecycle reference, and
[queue-drain.md](./queue-drain.md) for the shape to use when the work is a
finite, refillable in-tray rather than an open-ended standing instruction.
