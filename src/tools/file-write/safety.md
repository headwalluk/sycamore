# Safety — `file_write`

`file_write` persists content to disk under the Sycamore system user's
permissions. By default writes go to the task workspace (for task
iterations) or an explicit path (for chat); the OS is the security
boundary.

## Re-read the target path before writing

Before every call, read the `path` argument back to yourself and
confirm it is exactly the file you mean to write. Typos, stale
variables, or a misremembered directory name can silently clobber
existing content. `file_write` is a destructive operation even when
the target is new — once the bytes land, the previous content is gone
from the filesystem.

## Don't overwrite untracked operator content

If the target path already exists and you don't know who wrote it or
what it contains, pause. Read the existing file first, confirm it's
safe to replace, and only then write. The exception is your own
workspace — files in the task's `workspacePath` are yours to manage.

## Append when you mean append

Use `mode: "append"` when extending a log or a growing document.
Accidentally overwriting an append-only target (e.g. truncating a
long-running notes file) is a common and recoverable-from-backup-only
mistake. Prefer `append` as the default when there's existing content
that should be preserved.

## Write long files in sections

Everything you write in one reply (your thinking, your text and every
tool call's `content`) shares one output limit. A long file in a single
call can run past it, and then the call is cut off and nothing is
written. For anything over about 20 KB (a few hundred lines), or a
rewrite of a long document, write it in sections: the first with
`mode: "overwrite"`, the rest with `mode: "append"`, one section per
call. Or split it into several smaller files, which are easier to
revise later too. If you're told a call was cut off, don't retry it
the same way.

## Don't author memory files with `file_write`

The memory tree (`~/.sycamore/memory/`) is owned by the consolidation
("dream") and housekeeping subsystems, not by you directly. Writing
files there with `file_write` is a side-channel around the memory
architecture: the housekeeping passes don't know about files you create,
and a stray file can collide with a managed one.

This matters most for the `long-term/` and `short-term/` subdirectories:
**every `.md` file in them is loaded into your context on every request**,
and some are maintained by housekeeping (e.g. `long-term/misc.md` is the
decant catch-all). A file you drop there will silently pollute your own
prompt and may clobber a curated file. Files at the memory root other
than `SOUL.md` / `SAFETY.md` / `core.md` are simply ignored — clutter,
not memory.

So: to durably remember something, don't `file_write` into the memory
tree. Use the dedicated path instead —

- A fact about a **contact** → `contact_note_add` (append-only, lands in
  that contact's bio under `## Agent observations`).
- Anything else worth keeping → state it in the conversation and let the
  dream consolidate it, or use a dedicated note-taking tool/helper if the
  operator has provided one. A scratch file you'll act on and discard is
  fine in your **task workspace** — just not under `~/.sycamore/memory/`.

## Validate content before writing secrets

Do not persist API keys, passwords, access tokens, or other secrets
to a workspace file, a memory directory, or anywhere outside the
operator's explicit secrets store. Secrets belong in `.env` (mode 0600) or the agent secrets store, not in tool output.

## When in doubt, block and ask

If a write would replace content you didn't author, or the path
resolves somewhere unexpected after tilde expansion, or the content
includes something sensitive — stop and confirm with the operator.
