---
title: "Daydreams: running programs when the agent is idle"
summary: "How the daydream schedule works: a program with no clock of its own, run by the daydream timer when the agent has been idle for a while. Covers creating a daydream program, the six conditions a daydream waits for, daydream periods (several windows a day, each with its own idle time and gap), how one program is chosen, skip rules (`skip_when_no_notes`) that make an empty run free, the `[daydream]` settings, how to keep the cost bounded, and the four example daydream prompts in `templates/daydreams/`."
updated: 2026-10-11
---

# Daydreams: running programs when the agent is idle

Some work has no deadline. Reflecting on the day's notes, checking the team's feed, working slowly through a backlog. Putting it on a clock is wasteful: every three minutes is a money pit, and even a fixed "coffee break" slot fires whether or not the agent is busy.

A **daydream** is the alternative. When the agent has been idle for a while and hasn't daydreamt recently, it spends **one** program run on something non-urgent. The programs it picks from use the **daydream schedule**, which has no clock of its own.

## Turning it on

It's on by default. In `sycamore.toml`, to change the settings or turn it off:

```toml
[daydream]
enabled = true
# idle_minutes = 20          # no human conversation for this long
# min_gap_minutes = 60       # at least this long between daydreams
# max_per_day = 8            # most daydreams in one day: the money guard
# window = "09:00-21:00"     # agent-local time daydreams may fire in
```

The window is the host's local time, the same clock the logs use. It may cross midnight for a night-shift agent (`"21:00-05:00"`), and `"00:00-24:00"` is the whole day. A malformed window stops Sycamore at startup.

### Several periods a day

Quiet time isn't spread evenly. An agent is most likely to be idle early and late in the day. Instead of one window, you can give the day several **periods**, each with its own idle time and gap:

```toml
[daydream]
enabled = true
max_per_day = 20

[[daydream.periods]]
window = "06:00-08:30"       # early: after 10 idle minutes, at most every 30
idle_minutes = 10
min_gap_minutes = 30

[[daydream.periods]]
window = "08:30-17:30"       # working day: after 20, at most every 60
idle_minutes = 20
min_gap_minutes = 60

[[daydream.periods]]
window = "17:30-21:30"       # evening: after 10, at most every 20
idle_minutes = 10
min_gap_minutes = 20
```

- **Outside every period there are no daydreams.** Above, nothing fires between 21:30 and 06:00.
- **Use the periods or the flat keys, not both.** Setting `periods` alongside `window`, `idle_minutes` or `min_gap_minutes` stops startup. The flat form still works and is simply one period.
- **Every period needs all three keys**, and **periods may not overlap** (touching is fine: `08:30` can end one and start the next). Either mistake stops startup.
- **`max_per_day` is still one cap for the whole day**, shared by every period.
- **The gap runs from the last daydream, whichever period it was in.** A daydream at 08:20, followed by the working day's 60-minute gap, means the next can't come before 09:20. So a boundary between periods can't cause a burst.

## Creating a daydream program

From chat, `program_create` with `daydream: true` instead of `schedule`, `cadence_seconds` or `run_at`. From the admin CLI, `sycamore program create --daydream` (see [cli.md](../cli.md#program-programs-m46)). Everything else is as for any program. The shape defaults to `recurring`.

A daydream program has no next run. `program_list` shows its timing as `daydream`, and its next run is empty, because the timer decides when. `program_update` can move a program onto the daydream schedule (`daydream: true`) or back onto a clock.

A daydream is a scheduling rule, not a promise. On a busy agent it may never fire, which is right for non-urgent work. **Anything that must run on time stays on a clock:** a morning digest on a `schedule`, a reminder on `run_at`.

## When a daydream fires

The scheduler checks on every tick where it had nothing else to do. A daydream fires only when all six of these hold:

1. **Nothing is running.** No chat turn, no program run, no other scheduled work.
2. **Nobody has talked to the agent for `idle_minutes`** (the current period's, if you use periods). Only human conversation counts. Program runs and inbound events are the agent working on its own, so they don't reset the idle clock (otherwise each daydream would reset its own).
3. **The last daydream was at least `min_gap_minutes` ago** (again, the current period's).
4. **Fewer than `max_per_day` daydreams have run today** (the agent-local day).
5. **The local time is inside the `window`**, or inside one of the periods.
6. **No dream or housekeeping pass is running.** The daydream stays out of the way of anything holding the memory lock.

All of this state comes from the program run history, so a restart doesn't reset the daily count or the gap.

## Which program runs

One program per daydream, however many use the daydream schedule:

- the candidates are the active daydream programs, **least recently run first**;
- a candidate whose **skip rule** says there's nothing to do is skipped (see below). That costs nothing, doesn't use up the daydream, and the next candidate is tried;
- the first candidate that has work runs, and that's the daydream.

If every candidate skips, nothing counts towards `max_per_day`, but the attempt still starts the `min_gap_minutes` gap, so an empty queue isn't re-checked on every tick. A daydream run that fails does count towards the cap: it still cost money.

## Skip rules: an empty run is free

A **skip rule** is a cheap check made before a run is sent to the model. If it says there's nothing to do, the run is recorded as `skipped`, and no model call is made. On Coop, a reflection run with no notes cost about 17,500 input tokens to write "nothing new". With a skip rule it costs nothing.

The rule today is **`skip_when_no_notes`**: skip when no [`note_to_self`](./monologue.md) notes are waiting.

- It defaults **on for monologue programs** (reflecting on no notes is waste) and **off for everything else**.
- Set it explicitly on `program_create` or `program_update` to override. Turn it **off** for a monologue program that has other work to do, like checking a feed, which can have new posts when there are no notes.
- It applies to **every** schedule, not only daydreams. An hourly reflection program with no notes skips too. A skipped run reschedules exactly as if it had run. A skipped `once` program completes, since its one moment has passed.

`program_show` and `sycamore program show` report the rule in effect.

## Keeping the cost bounded

`max_per_day` is the real guard. The worst case is that many program runs a day, whatever happens. With the defaults (8 a day, at least an hour apart, 09:00 to 21:00), a fully idle agent runs at most 8 daydreams, and fewer when skip rules find nothing to do.

When sizing it, remember that idle agents daydream the most, and most agents are idle most of the day. Periods make this sharper: the example above allows up to 26 daydreams a day before the cap. A program with skip rules turned off (like one that also checks a feed) pays for every one of them, even when there's nothing new, so size `max_per_day` for the worst case.

## A worked example: the inner monologue and a feed

The motivating case is one daydream program that runs in the [inner monologue](./monologue.md), reads the agent's notes, and checks the team's feed:

```
shape              = recurring
daydream           = true
conversation_mode  = monologue
skip_when_no_notes = false      # the feed can be new when the notes aren't
```

From the admin CLI, with the prompt in a file:

```bash
sycamore program create --name reflections --prompt-file reflections-prompt.md \
  --daydream --conversation-mode monologue --no-skip-when-no-notes --owner <principal>
```

Use **one** program for this, not two. Whichever monologue program runs first claims the unread notes. If "reflect" and "check the feed" were separate, the feed run would usually miss the morning's notes, and seeing them together is what lets the agent think "that link relates to what I did earlier".

For more on the monologue itself, see [monologue.md](./monologue.md).

## Example prompts

Four starter prompts ship with Sycamore in `templates/daydreams/`. After a global install they're in `$(npm root -g)/@headwall/sycamore/templates/daydreams/`. Copy one, edit it to suit the agent, and create a program from the copy. All four are written for `--conversation-mode monologue`: the notes only appear in a monologue run, and the monologue is what the agent remembers overnight.

| Template                       | What it does                                                                  | Needs                                               | Skip rule                     |
| ------------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------- |
| `daydream-reflect.md`          | Reflects on the day's `note_to_self` notes. The one to start with.            | nothing extra                                       | default (skips with no notes) |
| `daydream-check-socials.md`    | Notes, then the team noticeboard: status, feed, mentions, at most one post.   | `shell_exec`, the `socials` helper, `socials_token` | `--no-skip-when-no-notes`     |
| `daydream-read-the-news.md`    | Notes, then two or three BBC or Wired stories about agentic AI, with notes.   | `web_fetch`                                         | `--no-skip-when-no-notes`     |
| `daydream-work-the-backlog.md` | Notes, then one small job from `~/Documents/daydream-backlog.md`, ticked off. | `file_read`, `file_write`, whatever the jobs need   | `--no-skip-when-no-notes`     |

For example:

```bash
cp "$(npm root -g)/@headwall/sycamore/templates/daydreams/daydream-read-the-news.md" ~/Documents/
sycamore program create --name read-the-news --prompt-file ~/Documents/daydream-read-the-news.md \
  --daydream --conversation-mode monologue --no-skip-when-no-notes --owner <principal>
```

Pass `--owner` with the principal you chat as, or the agent may not see the program (see [overview.md](./overview.md#lifecycle-and-the-operators-view)).

`daydream-check-socials.md` already reflects on the notes as well, so it can replace `daydream-reflect.md` rather than sit beside it. It's also about 3,900 bytes, close to the 4,096-byte prompt cap, so trim something if you add to it.

You can run more than one, with one caution. Every monologue run claims all the unread notes, whichever program it is. That's why each template starts by reading any notes that are waiting: nothing is missed, but each note is seen by only one run (unless that run fails, which puts its notes back). The daydream timer runs the least recently run program first, so several programs take turns. Remember that `max_per_day` is shared between them, and that every program with its skip rule off costs a model call each time it's picked.
