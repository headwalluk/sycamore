# Housekeeping: tidying memory and bios over time

The nightly **dream** ([`memory.md`](./memory.md)) is _append-only_. It folds each day's short-term memory into long-term, promotes durable facts into `core.md`, and adds to contact bios. It never goes back and reconciles what it wrote on previous nights. After weeks of real use that adds up. A contact bio accretes dozens of `## Dream updates (date)` sections restating the same handful of facts, and the same email or date of birth ends up written a dozen times across as many dates.

**Housekeeping** is the slower, second pass that runs _behind_ the dream and tidies what the dream wrote. It runs a set of **domains** (`sycamore housekeeping --target <domain>`), selected by `[housekeeping].targets`. They fall into four groups:

- **LLM tidies of internal markdown**: `bios` (contact biographies), `core` (`core.md`), and `long_term` (filing daily notes into long-term topic files). These rewrite files, so they're vault-backed and reversible.
- **Backup**: `backup` runs a full backup before anything else, so the night's copy is taken before any tidy or prune. It needs `[backup] dir`. See [`backup.md`](./backup.md).
- **Deterministic prune sweeps**: `conversations`, `programs`, `shell_output`, `captures`, `self_notes` and `tempfiles`, which reap accreted debris (database rows and files) from scheduled work, tool output, request captures, the inner monologue and your editor with no LLM call. They delete outright, because the vault can't version them, so they're age-gated and dry-run-previewable instead (see [below](#deterministic-prune-domains-conversations-programs-shell_output-captures-self_notes-tempfiles)).
- **Component updates**: `components` installs approved hub updates to the helpers already installed (see [below](#component-updates-components)).

Housekeeping is off by default, and only `bios` is in the default target list. **That isn't enough once the dream is running.** The dream files new core facts under `## Unfiled` in `core.md`, and only the `core` target sorts them, so without it that section grows for ever. Turn housekeeping on with the full set of targets from day one: see [Enabling housekeeping](#enabling-housekeeping-and-the-nightly-timer).

> **Two safety nets on the markdown tidies, both on by design.** The `bios`, `core`, and `long_term` tidies rewrite identity-adjacent trust data, so every change is (1) gated before it's written and (2) reversible per-file through the **vault**. You can run it, look at what it did, and roll any file back with one command. (The deterministic prune domains work differently. See their section.)

---

## The vault: per-file version history

Before housekeeping, `sycamore catalog` or the dream overwrites an internal markdown file, it takes a **vault snapshot**. The vault keeps timestamped versions of Sycamore's internal markdown (the memory tiers, the address-book bios, and `SOUL.md` / `SAFETY.md`) under `~/.sycamore/vault/`, mirroring the directory tree:

```
~/.sycamore/vault/address-book/jane-doe.md/
    2026-06-20T03-30-12.481Z.md
    2026-06-19T03-30-09.002Z.md
```

The vault versions **markdown only**. It categorically refuses the database, the encrypted secrets store, any `*.toml`, and anything outside `~/.sycamore/`. Secrets never enter it. It is distinct from a whole-node backup (`sycamore backup`, see [`backup.md`](./backup.md)): the vault is fine-grained _per-file undo_, not a snapshot of everything.

### Inspecting and rolling back

```bash
sycamore vault list    address-book/jane-doe.md          # versions, newest first
sycamore vault diff    address-book/jane-doe.md          # what changed vs the most recent version
sycamore vault diff    address-book/jane-doe.md <when>   # vs a specific version
sycamore vault restore address-book/jane-doe.md <when>   # roll the live file back
```

`<file>` is a path under `~/.sycamore/`, relative (as above) or absolute. `<when>` is the UTC timestamp shown by `vault list`. A `restore` snapshots the _current_ file first, so the restore is itself reversible (it prints the undo command).

### Pruning

Each time housekeeping, the dream or `sycamore catalog` snapshots a file, it prunes that file's old versions: delete versions older than `retention_days`, but always keep at least `min_keep` of the most recent regardless of age. There's no separate sweep, so a file nothing rewrites keeps its versions.

```toml
[vault]
retention_days = 90   # default
min_keep       = 10   # default, so quiet files never lose all their history
```

---

## Bio housekeeping: the "bio tidy" pass

`sycamore housekeeping` collapses an accreted contact bio into a single, de-duplicated biography. Each fact is stated once. It keeps the **newest** value for things that change (current location, schedule, projects), and the **most precise** value for stable facts (a date of birth: "14 March 1985" beats a later, vaguer "approximately 1985"). It drops transient log-noise ("currently on the sofa") and folds in the agent's observations. An LLM does the tidy. The _policy_ lives in the active memory strategy's `bio-tidy-prompt.md`.

### Two gates bracket every tidy

- **Eligibility (before the LLM call).** Only bios with real accretion are tidied, meaning at least `min_dream_sections` (default 3) `## Dream updates` sections. A short, new, or near-empty bio has nothing to collapse and is **left untouched**, so the pass can't restructure or mangle it.
- **Entity-retention (after the LLM call, before writing).** The rewrite is **rejected** (original kept) unless the name, every email address, and the birth year all survive. This is deliberately _not_ a "rejected if it shrank too much" gate. A good tidy is a large, intended shrink. What it guards against is information loss.

### Configuration

```toml
[housekeeping]
enabled            = false   # master switch, OFF by default; opt in (see below)
model              = "fast"  # alias for the tidy call (default; see note below)
temperature        = 0.2
max_tokens         = 8192
min_dream_sections = 3       # eligibility threshold
```

`model` defaults to `"fast"` (the built-in Haiku alias), which tidied real-world contact bios cleanly in validation. So the default is a sensible, cheap choice, not a placeholder. The tidy runs off the per-turn hot path, so if you'd rather spend a more capable model on it, point this at any alias you route. The built-in `chat`, `research`, and `code` aliases all map to Sonnet by default. It's optional.

### Running it by hand

```bash
sycamore housekeeping --dry-run                 # preview eligibility for every bio, no LLM, no writes
sycamore housekeeping                            # tidy all eligible bios (respects `enabled`)
sycamore housekeeping --contact jane-doe    # just one
sycamore housekeeping --force                    # ignore `enabled` AND the eligibility gate (one-off)
sycamore housekeeping --model <alias>            # override the model for this run
```

`--dry-run` is the safe way to see what _would_ happen. It prints, per bio, how many dream-update sections it has, whether it's eligible, and the must-keep entities the gate will protect. Start there.

---

## Core: keeping `core.md` to a budget (`core`)

`core.md` is loaded whole into every request, so its size is a cost on every turn. It has a budget, `[memory.core].max_tokens` (6,000 by default).

The dream adds new core facts under a `## Unfiled` section at the end of `core.md`. The agent sees them straight away; they just haven't been sorted yet. Each `core` run then does up to three things, skipping any with nothing to do:

1. **File the unfiled.** One call sees the section headings (with sizes) and up to 40 unfiled facts, and says where each goes: an existing section, a new section, down to long-term memory, or dropped as having no lasting value. Each drop is logged with its reason.
2. **Merge per section.** One call per section that received facts, seeing only that section and its new facts. A merge is refused, and its facts left unfiled for the next run, if it loses an email address or URL, or shrinks the section below half its size.
3. **Keep to the budget.** If core is still over budget, the model sees the sections (long ones cut into parts) as numbered blocks and says which to move to long-term memory, project detail first. The code moves the text, so the reply stays small however big core is.

**Nothing leaves core by being deleted.** Facts and sections moved out are written to `long-term/` as a daily-style file, `<timestamp>-core-demotion-dream.md`, and the next `long_term` run files them into topics like any daily. The decant takes these files straight away rather than waiting for the keep window, and they're only listed in the catalog index (not loaded in full) until then. Run `core` and `long_term` together.

**Keep a section in core for good** by marking its heading: `## Email <!-- keep -->`. Marked sections are never offered for demotion, however far over budget core is. Security rules and trust boundaries are the obvious candidates.

**Repairing a misfiled core.** Before M49 phase 3, the dream appended new facts to the end of the file, so they piled up under whichever section happened to be last. `--refile-section` moves a section's facts into `## Unfiled` (vault-snapshotted) so the normal steps re-file them:

```bash
sycamore housekeeping --target core --dry-run                  # size, sections, unfiled count
sycamore housekeeping --target core --refile-section "Paul's websites"
sycamore housekeeping --target core --target long_term         # a normal run
```

A large refile takes several runs to work through (40 facts a run). Every core write is snapshotted to the vault first, so `sycamore vault diff memory/core.md` shows what a run did.

---

## Long-term decant: filing dailies into topics (`long_term`)

The dream writes one dated daily file into `~/.sycamore/memory/long-term/` each night. The `long_term` target files those dailies into topic files, the catalog that long-term memory is built from (see [memory.md](./memory.md#long-term-memory-is-a-catalog)).

It runs when more than `[memory.long_term].max_daily_files` dailies are waiting (14 by default; core demotion files don't count), and files the oldest `decant_batch_size` (4) per run, so a backlog drains over several nights. Each daily goes through two kinds of model call, and neither ever sees the whole library:

1. **Routing**: the topic index and the daily's `###` sections. The model says which topic each section belongs to, whether it needs a new topic, or whether it's log-noise to drop.
2. **Merging**: one call per destination topic, seeing only that topic and the new notes for it. The reply is the merged topic, with a fresh title and one-line summary for the index. The merge is asked to keep the topic within `topic_max_tokens` (3,072); a topic that grows well past it is split, as described below.

**The daily is its own progress record.** Each section is removed from the daily once it's merged, and the daily is deleted when nothing's left. If a merge fails, those sections stay put and the next run picks them up.

**Topics can't outgrow the decant.** A merge rewrites its topic in full, so a topic has to stay small enough to rewrite. When a topic, plus the notes about to go into it, would pass 1.5 times `topic_max_tokens`, it's **split** instead: the model is shown the topic cut into numbered blocks (its `###` sections, with long sections cut into parts) and replies with a short plan saying which blocks stay and which move to new topics, with a title and summary for each. The code moves the text as it is, so however big a topic has grown, the reply stays small. The notes that triggered the split wait for the next run, when routing can see the new, smaller topics. Each run also splits up to three topics that are already too big.

**A daily that keeps failing is set aside.** If a daily fails three runs in a row (it can't be routed, or a merge or split keeps being rejected), it's taken out of the queue so it can't hold up everything behind it, and every run lists it at `warn`. Once you've fixed the cause, put it back with `--retry-set-aside`.

**Guards on every merge.** A merge is refused, and its sections kept, if the reply was cut off, if the topic doesn't come back under its own name, if a split would overwrite a different existing topic, or if it shrinks the topic below half its size (merging notes in should never lose content). Your `pinned` flag always survives. Every write and delete is snapshotted to the vault first.

Run it by hand, and check what it did:

```bash
sycamore housekeeping --target long_term           # one batch
sycamore housekeeping --target long_term --force   # a batch even inside the keep window
sycamore housekeeping --target long_term --retry-set-aside   # requeue dailies set aside after failures
sycamore catalog list memory                       # topics, sizes and summaries afterwards
```

The output reports sections merged, dropped and left over, any topics split, and any dailies set aside. `partial` means some sections were kept for the next run; the log says why.

## Deterministic prune domains (`conversations`, `programs`, `shell_output`, `captures`, `self_notes`, `tempfiles`)

Six housekeeping domains aren't LLM tidies at all. They're fast, deterministic sweeps that reap accreted debris (database rows and files) left behind by [programs](./programs/overview.md), by `shell_exec`, by request captures, by the inner monologue and by your editor. They run before the LLM tidies and don't need a model or provider.

- **`conversations`**: every program run (other than a monologue program) runs in a fresh throwaway conversation, tagged internally as ephemeral. Left uncollected these pile up, one per firing, forever. This sweep reaps ephemeral conversations older than the retention window: it deletes each one's turns and the conversation, while preserving program **run history** (it only nulls the run's link to the deleted thread). It also reaps the agent's [inner monologues](./programs/monologue.md) once the dream has finalised them and they're older than `monologue_retention_days` (30). Their content reached memory when the dream closed them, so the rows are only a record by then. An open monologue is never touched.
- **`programs`**: reaps terminal programs (`completed` / `cancelled` / `failed`) and their run history once they age past the retention window. It **never touches a program's `workspace_path`**. That directory is often a live project (in the `queue_drain` pattern it holds the queue and state), so cleanup removes the program row, never the files it worked on. Reclaiming a workspace stays a deliberate operator action.
- **`shell_output`**: reaps buffered `shell_exec` output files. Every command's stdout/stderr is saved to an owner-private file under `<data>/shell-output/`, so the agent can re-read large output without re-running the command, and it's auditable. This sweep deletes those files once they age past the retention window. The buffer dir is pure scratch, so the cap is in **hours**, not days.
- **`captures`**: reaps request/response captures (see `[capture]` in the [configuration reference](./configuration-reference.md#capture-debugging)) older than the retention window, a week by default. Captures are large, full copies of every captured request, and unpruned they grow without limit: one node collected 623 MB in five months.
- **`self_notes`**: for the [inner monologue](./programs/monologue.md). Deletes `note_to_self` notes the monologue has already read once they're older than the retention window (14 days by default), logs a summary of the last 24 hours (notes written, read and waiting), and warns if unread notes are more than two days old, which means the monologue program isn't running.
- **`tempfiles`**: deletes the backup (`SOUL.md~`, `core.md.~3~`) and auto-save (`#core.md#`) files an editor leaves behind, once they're older than the retention window (24 hours by default, so a backup from an edit you're still working on is left alone). It looks in `~/.sycamore`, the memory and address-book directories (wherever you've put them), handlers and helpers, and never in the data directory, your projects or the rest of your home. It deletes regular files only and never follows a symlink. Each file it deletes is logged by name. It matters most for `sycamore.toml~`, which is a second copy of every key in your config. Emacs's `.#file` lock links are left alone, because a live one looks the same as a stale one. `sycamore doctor` lists any leftovers it finds, whether or not this target is on.

```toml
[housekeeping]
targets = ["bios", "conversations", "programs", "shell_output", "captures", "self_notes", "tempfiles"]   # add them to opt in
ephemeral_conversation_retention_days = 14         # default (conversations)
monologue_retention_days              = 30         # default (conversations: finalised monologues)
terminal_program_retention_days       = 30         # default (programs)
shell_output_retention_hours          = 24         # default (shell_output; hours, not days)
capture_retention_hours               = 168        # default (captures; a week)
self_notes_retention_days             = 14         # default (self_notes)
tempfiles_retention_hours             = 24         # default (tempfiles; hours, not days)
```

**No vault, so no per-item undo.** The vault versions markdown only. It categorically refuses the database, and doesn't cover scratch buffer files. These sweeps delete outright, which is why they lean on being **age-gated** (the rows and files are old and inert by the time they're eligible) and **previewable** rather than reversible. Always dry-run first:

```bash
sycamore housekeeping --target conversations --target programs --target shell_output --target captures --target self_notes --target tempfiles --dry-run
```

`--dry-run` reports how many rows/files each sweep _would_ reap without deleting anything. Recovery of a mistaken prune is a job for a whole-node [backup](./backup.md), not a per-file restore.

---

## Component updates (`components`)

If you install helpers from the hub, the `components` target asks the hub about each installed component every night and installs any approved update. It never installs a new component, and it skips pinned helpers and any you've changed locally. There's no model call. Without `[hub] url` it's skipped with a warning. The results are in the log. See [`components.md`](./components.md).

---

## Enabling housekeeping (and the nightly timer)

Housekeeping is **off by default**, and the default target list is only `bios`. Turn it on with every target from the start. Each one has its own gate, so on a new node most runs do nothing:

- `bios` waits for three dream-update sections in a bio.
- `core` makes no model call unless there are unfiled facts or core is over budget.
- `long_term` keeps the last 14 dailies before it files any.
- The prune sweeps only touch rows and files past their retention window.

**1. Enable it** in `~/.sycamore/sycamore.toml`:

```toml
[housekeeping]
enabled = true
targets = ["backup", "bios", "core", "long_term", "conversations", "programs",
           "shell_output", "captures", "self_notes", "tempfiles"]
```

Leave out `backup` if you don't have `[backup] dir` set (Sycamore refuses to start with the target listed and no `dir`), or if you back up from cron instead. `self_notes` only has work to do if the [inner monologue](./programs/monologue.md) is on. Add `components` if you install helpers from the hub.

`model` defaults to `"fast"`, which handles bios well. It's one alias for all three tidies, so point it at a Sonnet-class alias (`model = "chat"`) if you'd rather spend more on core and the long-term decant.

**2. Preview, then trust.** `sycamore housekeeping --dry-run` shows what each target would do, with no model call and no writes. For a first look at a real tidy, run one bio by hand. It's reversible via the vault:

```bash
sycamore housekeeping --force --contact <a-busy-contact>
sycamore vault diff address-book/<a-busy-contact>.md     # eyeball the change
# happy? leave it. not happy?
sycamore vault restore address-book/<a-busy-contact>.md <when>
```

**3. Schedule the nightly pass.** `sycamore init` drops the timer and service into `~/.config/systemd/user/` but doesn't enable them. If they're missing on an older host, copy `sycamore-housekeeping.{timer,service}` from the package's `systemd/` directory. Then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now sycamore-housekeeping.timer
systemctl --user list-timers sycamore-housekeeping.timer   # confirm it's scheduled
```

The timer fires at **03:30** local time, half an hour after the dream's 03:00 default. The two share a lockfile, so if a long dream is still running, housekeeping waits for it, for up to 30 minutes, rather than overlapping. If the dream still holds the lock after that, the LLM tidies skip that night and say they couldn't acquire the lock. Change the time with a drop-in (`~/.config/systemd/user/sycamore-housekeeping.timer.d/override.conf`), not by editing the shipped unit.

If `enabled` is left `false`, the timer still fires but the run is a clean no-op (it logs "Housekeeping is disabled" and exits successfully). So a scheduled-but-disabled housekeeping is harmless, not a failure.

---

## See also

- [`memory.md`](./memory.md): the memory tiers, the dream, and the locking model housekeeping shares.
