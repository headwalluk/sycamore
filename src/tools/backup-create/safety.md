# `backup_create` — safety considerations

This tool takes a backup now. It's safe to run, but the mirror only holds one copy of each file, so _when_ you run it matters.

## Mirror before a risky edit, not after

Take a mirror before you make a change you might want to undo, such as rewriting one of your helpers. Then there's a good copy to restore from.

Once you notice something has gone wrong, don't mirror. Restore first. A mirror copies the live files over the backed-up ones, so mirroring after a mistake replaces the good copy with the broken one. The same goes for deletions: a file you deleted by accident disappears from the mirror too.

## Full backups are for when someone asks

`mode: "full"` also writes a snapshot archive, which takes disk space and is kept for weeks. Use it when a person explicitly asks for a full backup or a snapshot, not as a routine step. Scheduled backups already make snapshots.

The tool refuses a second full backup within an hour of the last snapshot. If that happens, tell the person when the last one was made. Only set `even_if_recent` if they then ask for another anyway.

## Never in a loop

Don't call this repeatedly, and don't build a program that runs it on a schedule. The operator schedules backups.
