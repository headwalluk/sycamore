# `backup_restore` — safety considerations

This tool overwrites a live file with its copy from the backup mirror. It's a way back from your own mistakes: a helper you broke, a project file you deleted.

## Check before you restore

Use `backup_search` first and look at what you're about to restore. The mirror holds one copy per file, from when it last ran. If the mirror ran after the mistake, the mirror has the mistake too, and restoring it achieves nothing. In that case stop and tell the person: older copies are in the snapshots, and getting one out is the operator's job.

## Say what you did

Tell the person which file you restored, and where the replaced file was saved. The tool keeps the file it overwrote under the backups `restores/` directory, so a wrong restore can be undone. Mention that path so they can find it.

## One file at a time

If a whole directory needs putting back, that's a bigger change than this tool is for. Describe the problem to the person rather than restoring dozens of files one by one.

## What you can't restore

Sycamore's own directory is off limits: memory, config, the address book and the database. The operator restores those. Don't try to reach them another way, for example by copying out of the mirror with `shell_exec`.
