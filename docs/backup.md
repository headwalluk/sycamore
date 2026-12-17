---
title: Backups
summary: How a Sycamore node backs itself up. `[backup] dir` turns it on. `sycamore backup mirror|snapshot|full|status` keeps a live mirror of the agent's directories (with a safe copy of the running database) plus timestamped .tgz snapshots, pruned by age. Covers what gets backed up, running it from cron or the housekeeping timer, the agent's own backup_search / backup_restore / backup_create tools and their limits, and putting things back by hand.
updated: 2026-10-11
---

# Backups

A node backs itself up into one directory, set by `[backup] dir` (usually `~/backups`). Inside it are two things:

- **The mirror** (`mirror/`). A live copy of the agent's directories, refreshed each time a backup runs. It's a plain directory, so getting a file back is a `cp`. A file you delete is deleted from the mirror on the next run too.
- **Snapshots** (`snapshots/`). Timestamped `.tgz` archives of the mirror. They're the history: the mirror only holds the latest copy of each file, the snapshots hold what it looked like on each day. Old ones are deleted after `snapshot_max_days` (60 by default).

There's also `restores/`, where the agent's `backup_restore` tool keeps a copy of any file it overwrites.

The backups directory holds your `sycamore.toml` (with provider keys) and the secrets store, so Sycamore keeps it owner-only (`0700`) and makes snapshots `0600`. If you copy backups off the machine, look after them accordingly.

## Turning it on

```toml
[backup]
dir = "~/backups"
```

That turns backups on, but nothing runs them until you schedule them (see [Scheduling it](#scheduling-it)). A new install (`sycamore init`) ships with this line already set. An existing node doesn't get it on upgrade: add it yourself.

rsync must be installed (`apt install rsync`). With `dir` set, Sycamore refuses to start without it. A node with no `dir` never uses rsync and isn't checked.

Sycamore also refuses to start if `dir` is inside a directory that is itself backed up, such as `~/Projects/backups`. The mirror would copy itself on every run.

## What gets backed up

The list comes from your config, not a hard-coded set:

| Backed up                              | Why                                                                               |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| The Sycamore directory (`~/.sycamore`) | Memory, the vault, the address book, the secrets store, the TOML and the database |
| `[directories] helpers`                | Your helpers and the agent's                                                      |
| `[directories] projects`               | Program workspaces and the agent's projects                                       |
| `[backup] extra_dirs`                  | Anything else, such as `~/Notes` or `~/scripts`                                   |

If you've moved part of the Sycamore directory elsewhere with `[directories]` (the data or memory directory, say), that's backed up too. Your Documents, Downloads, Pictures, Music and Videos directories are **not** included by default, because they can be huge. Add one to `extra_dirs` if you want it.

Every backed-up directory must be inside your home directory, because the mirror is laid out by home-relative path: `~/helpers` lands in `mirror/helpers`, `~/.sycamore` in `mirror/.sycamore`. A directory that doesn't exist yet (a new agent with no projects) is skipped with a warning.

The usual rebuildable clutter is left out: `node_modules`, `__pycache__`, `.venv`, `venv`, `*.pyc`, `.mypy_cache`, `.pytest_cache`, `.ruff_cache`. Set `excludes` to use your own list instead. `.git` directories are kept: that history is worth having.

```toml
[backup]
dir = "~/backups"
extra_dirs = ["~/Notes", "~/scripts"]
# excludes = ["node_modules", "*.log"]   # replaces the built-in list
# snapshot_max_days = 60
```

### The database

Sycamore's SQLite database runs in WAL mode, so recent changes sit in a separate `-wal` file until SQLite folds them in. Copying the files while the agent runs can capture a state that never existed, and the result can open fine with recent changes quietly missing.

So the backup doesn't copy the database files. It asks SQLite for a consistent copy of the live database (its online backup API), checks the copy, and writes it into the mirror as a single self-contained `sycamore.sqlite`. The mirror never holds a `-wal` or `-shm` file. This works while the daemon is running.

Backups support SQLite only. On a Postgres or MySQL node, a backup refuses and tells you to back the database up with its own tools (`sycamore database backup` dumps it as SQL).

### Memory files

The dream and housekeeping rewrite memory files overnight. The backup mirrors the Sycamore directory while holding their lock, so it never catches `core.md` halfway through a rewrite. If a dream is running, the backup waits for it (up to half an hour).

The dream doesn't wait: if a backup is holding the lock at the moment the dream starts, that night's dream stops and logs why. The lock is held only while the Sycamore directory itself is mirrored, which takes seconds once the first mirror is done. Still, schedule a cron backup well away from the dream's time (03:00 by default).

The lock file itself (`data/dream.lock`) is never copied into the mirror, whatever `excludes` says. A restored lock file would stop every dream until someone deleted it.

The attachment store (`data/attachments/`) is never copied either. It holds week-old copies of files the agent attached in chat, and the agent can attach them again. See [attachments.md](./attachments.md).

## The commands

```bash
sycamore backup mirror     # copy the database, then rsync every backed-up directory
sycamore backup snapshot   # archive the current mirror, then delete old snapshots
sycamore backup full       # mirror, then snapshot
sycamore backup status     # when the last mirror ran, and the newest snapshot
```

`snapshot` archives the mirror as it is. It doesn't refresh it first, so if nothing has mirrored for a while, you're archiving old data (it warns when the mirror is more than a day old). Use `full` unless you know the mirror is fresh.

Snapshots are named after the agent's user and the local time, for example `zee-2026-09-30_01-00-02.tgz`. One the agent made itself ends `-agent.tgz`. Only files named exactly like that are ever deleted for age, so an archive of your own in the same folder is left alone.

`status --json` gives the same information in a form a monitoring script can read.

Only one backup runs at a time. A second one started while the first is running fails straight away with "another backup is already running".

## Scheduling it

Pick one of these.

**From cron.** Easy to see and change, and cron emails you when a job fails:

```cron
30 0 * * * /home/zee/.local/bin/sycamore backup full > /dev/null
```

Progress goes to stdout and problems to stderr, so sending stdout to `/dev/null` means you only hear about failures and warnings. Use the full path to `sycamore`, because cron runs with a short `PATH`.

**From the housekeeping timer.** Add `"backup"` to the housekeeping targets:

```toml
[housekeeping]
enabled = true
targets = ["bios", "backup"]
```

With housekeeping enabled and its timer running (see [`housekeeping.md`](./housekeeping.md#enabling-housekeeping-and-the-nightly-timer)), this runs a full backup each night before the other targets, so it's taken before anything is tidied or pruned. If it fails, the run is marked failed, but the other targets still run. Listing `"backup"` without `[backup] dir` stops Sycamore at startup.

A new install has `dir` set but neither of these: `backup` isn't in the default targets, and housekeeping is off. You can run `sycamore backup ...` by hand either way.

## The agent's backup tools

With `[backup] dir` set, the agent gets three tools. They exist so it can undo its own mistakes: a helper it broke, a project file it deleted.

- **`backup_search`** finds files in the mirror and says whether each live file is the same, different or missing.
- **`backup_restore`** puts one file back from the mirror. It copies the file it overwrites to `restores/<time>/…` first, so a bad restore can be undone.
- **`backup_create`** takes a backup now: a mirror by default, or a full backup (mirror plus a snapshot) when someone asks for one. It refuses a second full backup within an hour of the last snapshot unless the person asks again.

What they can't do:

- **They only reach your helpers, projects and `extra_dirs`.** Nothing under the Sycamore directory: not memory, config, the address book, the secrets store or the database. Those are yours to restore. Memory and bios also have the vault (see [`housekeeping.md`](./housekeeping.md)).
- **They search and restore from the mirror, never from snapshots.** Snapshots are for you, by hand. The agent can create one, but can't read or delete them.
- **One file at a time.**

The mirror holds one copy of each file. If the agent breaks a helper and a mirror runs before anyone notices, the mirror has the broken copy too, and the good one is only in a snapshot. The tools' safety notes tell the agent to mirror before a risky edit, and to restore before mirroring once something has gone wrong.

## Getting things back by hand

**One file.** Copy it out of the mirror:

```bash
cp ~/backups/mirror/helpers/socials/socials.py ~/helpers/socials/socials.py
```

**An older version of a file.** List a snapshot, then pull the one file out of it:

```bash
tar -tzf ~/backups/snapshots/zee-2026-09-28_00-30-01.tgz | grep socials
tar -xzf ~/backups/snapshots/zee-2026-09-28_00-30-01.tgz -C /tmp helpers/socials/socials.py
```

**The database.** Stop the daemon first. Replacing the database under a running Sycamore is a good way to lose data.

```bash
systemctl --user stop sycamore
cp ~/backups/mirror/.sycamore/data/sycamore.sqlite ~/.sycamore/data/sycamore.sqlite
rm -f ~/.sycamore/data/sycamore.sqlite-wal ~/.sycamore/data/sycamore.sqlite-shm
systemctl --user start sycamore
```

Remove the old `-wal` and `-shm` files as shown: they belong to the database you replaced, not the copy.

**More of the Sycamore directory.** If you put back a whole directory under `~/.sycamore` (memory, say, or all of it), do it with the daemon stopped, as for the database. Then check for a `dream.lock`:

```bash
rm -f ~/.sycamore/data/dream.lock
```

Backups from 0.59.1 on never contain one, but mirrors and snapshots taken by 0.59.0 always do: that version copied the lock the backup was holding at the time. Left in place, it stops the dream from running.

## See also

- [`configuration-reference.md`](./configuration-reference.md#backup): the `[backup]` keys.
- [`cli.md`](./cli.md#backup-mirror-snapshots-and-status): the `sycamore backup` commands.
- [`housekeeping.md`](./housekeeping.md): the vault, per-file undo for memory and bios.
