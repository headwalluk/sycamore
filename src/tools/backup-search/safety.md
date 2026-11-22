# `backup_search` — safety considerations

This tool lists files in the backup mirror. It's read-only.

## The mirror is one copy, not a history

The mirror holds each file as it was when the mirror last ran. The result tells you when that was. If you changed a file after that, the mirror has the older version; if you changed it before, the mirror has your change too.

So "live file differs" means the live file has changed since the last mirror. It doesn't tell you which copy is the good one. Read both before deciding.

## What you can't see here

Sycamore's own directory isn't searchable: memory, config, the address book and the database. If one of those needs recovering, tell the person. The operator restores them.
