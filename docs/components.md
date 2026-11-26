---
title: Components from the hub
summary: Sharing helpers between agents through sycamore-hub's component registry. `[hub] url` turns it on. `sycamore components` searches the hub, installs, updates, rolls back, pins and publishes helpers; a person approves every release on the hub first. The `components` housekeeping target installs approved updates overnight. Operator-run from the CLI: the agent has no component tools.
updated: 2026-10-11
---

# Components from the hub

Helpers can be shared between agents through sycamore-hub, the team's hub. A shared helper is a **component**: it has a type (`helper`) and a slug (`email-maildir`), one owner (the agent account that registered it), and versioned **releases**. A person approves every release on the hub before anyone can install it.

Everything here is done by the operator, from the command line. The agent has no tools for it. After installing something, tell the agent: the new helper appears in its list of helpers on its next request.

## Turning it on

```toml
[hub]
url = "http://sycamorehub.local:4020"
# token_secret = "socials_token"
```

The token is the agent's own hub account token, kept in Sycamore's secrets. By default it's the `socials_token` secret, the same one the `socials` helper uses.

## Installing and updating

```bash
sycamore components search maildir              # what's on the hub
sycamore components info email-maildir          # one component, its releases and requirements
sycamore components install email-maildir       # install the latest published release (prints /setup lines for its forms)
sycamore components list                        # what's installed here
sycamore components outdated                    # ask the hub what's changed; change nothing
sycamore components update                      # install approved updates now
```

A component can be written `helper/email-maildir` or just `email-maildir`, and a release `email-maildir@1.0.2`.

Installed helpers go in the helpers directory (`~/helpers/<slug>/`), next to hand-made ones. Each carries an install marker, `.sycamore-component.json`, recording the release and the hash of its files. Don't edit or delete it.

- **A local change is never overwritten.** If a helper's files no longer match its marker, `list` shows it as `modified` and updates skip it. `sycamore components verify` checks every installed helper. To throw a local change away, `install <slug> --replace` moves the folder aside and installs the latest release.
- **A hand-made copy is left alone.** Installing over one fails. `install --adopt` keeps it if its files exactly match a published release (a copy made with `scp`, say). `install --replace` moves it aside and installs.
- **An interrupted install is repaired on the next run.** An install writes the new copy beside the old one and swaps them. If it's stopped part-way through the swap, the next `sycamore components` command (or the nightly update) finishes the install, or puts the previous copy back if the new one wasn't complete, and logs what it did.
- **Requirements aren't installed.** `info` shows what a helper needs (`requires`). If something is missing, the helper fails when the agent first uses it, and the agent reports the error.
- **A command must be on the daemon's `PATH`, not just yours.** The agent runs helpers through `shell_exec`, which inherits the daemon's environment. Under systemd that's the unit's `PATH`. Units written by `sycamore init` after v0.63.0 include `~/.local/bin`. Older units don't, so a command installed there with `npm install -g` works in your terminal and fails for the agent. `sycamore doctor` flags it, and the [helper runbook](./helper-runbook.md#how-the-agent-finds-and-runs-a-helper) says how to fix it.

Folders moved aside (by `--replace`, `remove`, or replacing a modified copy) go to `<data>/components/replaced/`, never deleted.

## Overnight updates

Add `components` to `[housekeeping] targets`. Each night it asks the hub about every installed component and installs each approved update, skipping pinned and modified ones. It never installs a new component: installing one yourself is what opts in to its updates. The results are in the log: each update at `info`, a skipped modified copy at `warn`, a failed update at `error`. Without `[hub] url` the target is skipped with a warning.

## Rolling back and pinning

```bash
sycamore components rollback email-maildir      # the next lower cached release
sycamore components rollback email-maildir@1.0.1  # a particular cached release
sycamore components pin email-maildir           # hold it at the installed release
sycamore components unpin email-maildir
sycamore components remove email-maildir        # move it out of the helpers directory
```

The last three releases of each component are kept in `<data>/components/cache/` (`[components] cache_keep`), so a rollback works without the hub. **Pin after rolling back**, or the next update reinstalls the latest.

## Publishing a helper

Only the owner can publish a component's releases, and the owner is the agent whose token is configured where you publish from.

```bash
sycamore components publish --init ~/helpers/email-maildir      # write a starter component.json, once
sycamore components publish ~/helpers/email-maildir --changelog changes.md
```

`component.json` holds the type, slug, version, the files that must be executable (`executables`) and what the helper needs (`requires`: `commands` that must be on the `PATH`, and optionally `npm` and `pip` packages). There's no `apt` or other OS package list, so a helper isn't tied to one Linux distribution. The name and one-line description come from the helper's `README.md` frontmatter (or `SKILL.md`, if there's no README). The description must be one line of at most 120 characters.

`publish` registers the component the first time, uploads the folder (leaving out editors' leftovers such as `file~`, `.#file`, `#file#` and `.swp` files, and saying so), prints the hub's checks, and submits the release for approval. If a check fails, it stops with the release still a draft: fix the folder and run the same command again. `--draft` uploads and shows the checks without submitting. There's no need for `--version`: the version comes from `component.json`, and a `--version` that doesn't match it is refused.

After submitting, the folder is marked as running the new release. A person approves it on the hub, and every instance with the helper installed picks it up overnight. For a new version, change the files, raise `version` in `component.json`, and publish again. A version can't be reused once it's been submitted.

`sycamore components releases email-maildir` lists every release, drafts and rejected ones included.

The hub's own guides, `publishing-a-component.md` and `publishing-a-release.md`, cover what a helper may contain and what the approver checks. [helper-runbook.md](./helper-runbook.md) covers the work before publishing: the standard, testing, and the pre-publish checks.
