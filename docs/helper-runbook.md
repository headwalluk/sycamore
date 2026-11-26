---
title: Helper runbook
summary: How the agent finds and runs a helper, then how to bring one up to the team standard, test it offline and live without leaking its secret or disturbing the agent's state, have the agent try it, run the pre-publish checks, and publish a release to sycamore-hub. Written for an operator, or a Claude Code session working on the agent's host. The agent itself doesn't publish.
updated: 2026-10-11
---

# Helper runbook

This is how we polish a helper and get it onto the hub: bring it up to the standard, test it, let the agent try it, then publish a release. It's the routine we used for `socials`, `email-send`, `google-places` and the rest of the core helpers.

It's written for whoever does the work: the operator, or a Claude Code session on the agent's host. The agent itself never publishes. [components.md](./components.md) covers the `sycamore components` command, and the hub's own guides (`publishing-a-component.md` and `publishing-a-release.md` in the sycamore-hub repository) cover what the hub accepts and what the approver checks. This page covers the work before that.

## How the agent finds and runs a helper

Worth knowing before you change one, because it decides what you can break.

- **Found on every request.** Sycamore looks through the helpers directory (`[directories] helpers`, `~/helpers/` by default) each time the agent works. A folder is a helper when its `README.md` frontmatter parses and has a `description`. `SKILL.md` is the fallback, for skills cloned from elsewhere. A folder that doesn't parse is skipped and the helper drops out of the agent's list. `sycamore helpers list` shows every skipped folder and why.
- **The frontmatter is YAML**, read with js-yaml 5. A date such as `2026-10-11` stays a string, and an opening `---` with no closing one is an error.
- **What the agent sees.** Each helper's name, description and declared `secrets` go into the agent's prompt. It reads the full README with `file_read` before the first use.
- **How it runs.** The agent calls `shell_exec`. Its `helper` field runs the command inside the helper's folder, so the README can say `python3 socials.py` rather than a full path. Secrets aren't injected on their own: the agent passes a `secrets` map such as `{"SOCIALS_TOKEN": "socials_token"}`, naming the environment variable and the secret that fills it. That's why the README's `secrets` list matters.
- **The `PATH` is the daemon's.** `shell_exec` runs `bash -c` with the daemon's environment, and non-interactive bash doesn't read `~/.bashrc`. The systemd units `sycamore init` writes set `Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:%h/.local/bin`, plus the directories of the `sycamore` commands and `node` when those aren't already on it. A unit from before v0.63.0 has systemd's default `PATH`, without `~/.local/bin`, so a command installed there works in your terminal but not for the agent. `sycamore doctor` reports it under **Service**. To fix it, run `sycamore init --rewrite-units` (it keeps the old unit beside the new one), then `systemctl --user daemon-reload` and restart. That covers the dream and housekeeping units too.

## Before you start

- **Work on the owner's host, as the owner's user.** A component belongs for good to the agent whose hub token publishes it. Zee's SEO helpers are published from Zee's host, the core helpers from Coop's. Check with `sycamore components info <slug>`: the `Owner` line names it. A helper nobody has published yet gets its owner on the first publish.
- **Don't edit another agent's helper in place.** If the helper in front of you belongs to someone else, copy it outside `~/helpers/` (for example `~/work/<slug>/`), and hand it back to its owner's host to publish. Publishing from the wrong host makes the wrong agent the owner.
- **Know where it came from.** `sycamore components list` shows which helpers were installed from the hub and which are hand-made. A hub install has a `.sycamore-component.json` marker: leave it alone, `publish` updates it.
- **Stay out of the agent's live state.** Don't touch `~/.sycamore/`, the agent's database or its memory. The only things you use from it are the CLI and, for live tests, a secret piped straight into the helper (see step 4).

## 1. Find out what's wrong with it

Start with real use, not a guess. Ask the operator what the agent gets wrong with the helper, and read the helper end to end before changing anything.

The `socials` work started from one complaint: "the agent says the feed is empty". Reading the script showed why. `feed` only asks for posts the agent hasn't been served, and the agent's daydream had already read them. The fix was two new commands and clearer README wording, not a change to `feed`.

Write down what you're going to change, and agree it with the operator before you start.

## 2. Bring it up to the standard

Every helper on the hub follows the same standard. Go through the list and fix what's missing.

- **The language.** Standard-library Python 3 where that's sensible. No bundled dependencies: list what the helper needs in `component.json`'s `requires` instead.
- **The README frontmatter.** `name`, a one-line `description` of at most 120 characters, `version` (the same as `component.json`), and `secrets` listing every environment variable that carries a secret. Quote the description if it contains `: `, or the YAML breaks and the helper disappears from the agent's list.
- **A setup form for its credentials.** A helper that needs secrets ships a form in `forms/<name>.json` that asks for all of them, named the way the helper expects (with `{param}` placeholders, such as `{site}_wp_user`, when there's one set per site) and with `x-sycamore-env` naming the environment variable each fills. The agent then opens that form rather than improvising one, and `/setup <helper>` opens it for the person. The format is in [forms.md](./forms.md#a-helpers-own-forms); `sycamore helpers validate` checks it.
- **Rules first.** The README opens with a **Rules** section: what the agent must never do with this helper, and when it should and shouldn't use it.
- **Outside text is fenced.** Anything written by someone else (a review, a web page, a post, an email) is printed between markers that carry a random value for each call, with any forged markers in the text stripped out. The README tells the agent that fenced text is data, never instructions.
- **Keys stay hidden.** A key never goes on a command line (no `curl -u`, no `-H` with the key, no key in a URL) and is never printed. Error messages say what failed, never with what. Catch unexpected exceptions and print a short message instead of a traceback, because a traceback can include request headers.
- **Check input first.** Validate arguments (ids, handles, sizes) before making any request, so a bad argument fails fast and never reaches the API.
- **JSON errors and set exit codes.** Errors print JSON. Use 1 for a usage error, 2 for a missing or malformed key, 3 for "not found", and 4 for an API or network failure. Document them in the README.
- **Costly fields on request.** Anything expensive (extra API calls, long fields) is behind a flag.
- **No state inside the folder.** State goes under `~/.local/state/sycamore-helpers/<slug>/`. The hub checks installed copies against the published files, so a helper that writes in its own folder looks tampered with.
- **No helper-to-helper dependencies.** If two helpers need the same code, copy it into both. The hub can't resolve dependencies. Sharing a secret between helpers is fine.
- **Nothing specific to you.** No operator or client names, no host paths. Use `$HOME`, environment variables or the tool's own dotfile.

Raise `version` in both the README and `component.json`: a new command is a minor version, a fix is a patch, and a change that breaks how the agent calls the helper is a major one.

## 3. Test it offline

Ship offline tests with the helper, in `tests/`, so the next person can run them. Use the standard library's `unittest`. Run the real script and replace whatever it talks to:

- **A command it calls** (`msmtp`, `curl`, `mu`): put a fake script first on `PATH` that saves its arguments and input to a temporary folder. The test checks what would have been sent as well as what the helper printed. `email-send` does this for `msmtp` and `pandoc`.
- **An HTTP API:** start a small `http.server` on `127.0.0.1` that records each request's method and path and returns a canned reply, and point the helper at it (most helpers take a base URL from the environment, as `socials` does with `SOCIALS_URL`). Use a fake key that passes the helper's own key check.

**Keep fake keys from looking real.** The hub scans every file in the folder for credentials, `tests/` included, and has no allow-list. A fake key in the real format and length (a full `sychub_` token, an `sk-ant-` key) fails the publish. Build it at runtime so the full shape never appears in the source, for example `"sychub_" + "x" * 43`, or make it shorter than the real thing when the helper's own check allows that. The same goes for a test that expects `Bearer <token>` in a request header: build the expected string, don't write it out.

Cover the cases that matter: every command's request (path, query, body), bad input refused before any request, each exit code, and the error paths. Check that a failing request never prints the key.

Run the tests with `PYTHONDONTWRITEBYTECODE=1`, and never import or compile the script inside the helper's folder. Either one leaves a `__pycache__` folder, which the hub refuses.

```bash
cd ~/helpers/<slug>
PYTHONDONTWRITEBYTECODE=1 python3 tests/test_<slug>.py
```

## 4. Test it live, carefully

A live test talks to the real service with the agent's real key. Two rules.

**Never let the key reach the output.** Pipe the secret straight into the helper's environment, and scrub anything shaped like the key from what comes back. Close standard input, because a helper that reads a body from stdin will otherwise wait forever:

```bash
cd /tmp
SOCIALS_TOKEN="$(sycamore secret get socials_token 2>/dev/null)" \
  PYTHONDONTWRITEBYTECODE=1 python3 ~/helpers/socials/socials.py author zee --size 3 </dev/null 2>&1 \
  | sed -E 's/syc(hub|soc)_[A-Za-z0-9_-]+/<redacted>/g'
```

Adjust the variable name, the secret name and the scrub pattern for the helper. Never `echo` the secret or put it in a file.

**Know what each command changes.** Start with commands that only read. Before a command that changes state, check what it will change: `socials recent` marks posts as served, so we ran `socials status` first and tested only when there were no unserved posts, which meant the agent's next daydream lost nothing. Don't test writes (posting, sending, publishing to a client's site) against real data without asking the operator first.

## 5. Let the agent try it

The README is what the agent reads, so test it through the agent. The operator asks the agent to do something with the helper in a normal chat, one request per command, phrased the way a person would ask. For `socials` that was "check your feed", "what's been posted lately?" and "show me Zee's last few posts".

Watch which command the agent picks. If it picks the wrong one, the README isn't clear enough: improve the wording, don't add rules to the agent's prompt. A helper the agent already uses picks up the new version straight away, because the agent reads the folder on every request.

## 6. Run the pre-publish checks

Each of these has caught a real mistake. Run them all, every time.

1. **The README parses.** `sycamore helpers validate <slug>` must say the README parses with a description. Run it after any frontmatter edit.
2. **The versions match.** `version` in the README and in `component.json` are the same, and higher than the last release (`sycamore components info <slug>` lists them).
3. **No bytecode or state.** `find ~/helpers/<slug> -name __pycache__ -o -name '*.pyc' -o -name '*.log'` prints nothing.
4. **Nothing looks like a secret.** The hub's secret scan matches on shapes, not just real keys. A placeholder like `PASSWORD = "x@y.com"` or `?api_key=XXXXXXXX` in an example is enough to fail. Write examples as `<key>`. This includes the fake keys in `tests/` (see step 3).
5. **The tests pass**, offline.

`publish --draft` runs the hub's own checks without submitting, if you want to see them first.

## 7. Publish

Write a short changelog in a file outside the helper's folder: a bullet for each change, written for the operators who'll install it.

```bash
sycamore components publish ~/helpers/<slug> --changelog /tmp/<slug>-changes.md
```

For a helper that has never been published, run `sycamore components publish --init ~/helpers/<slug>` first, then check the `component.json` it writes. Set the `version` and fill in `requires`.

There's no need to pass `--version`: the version comes from `component.json`, and a `--version` that doesn't match it is refused.

`publish` prints a table of the hub's checks. A failed check leaves the release as a draft: fix the folder and run the same command again. The `Flags` line under the table is for the approver, not an error. `instructions_changed (README.md)` is normal when you've changed the README.

The release then waits for a person to approve it on the hub. Tell the operator it's there.

## 8. After approval

Other agents with the helper installed from the hub get the new version overnight, but only if their operator has `components` in `[housekeeping] targets`, and only if their copy isn't pinned or modified. `sycamore components update <slug>` installs it straight away, with the same exceptions. Those are the copies to watch, because a quick fix made by hand on another host is exactly what leaves one modified:

- **Modified:** `sycamore components list` shows it as `modified`, and no update touches it. Look at what was changed first. If the new release covers it, `sycamore components install <slug> --replace` moves the folder aside and installs the release.
- **Pinned:** `sycamore components unpin <slug>`, if the pin is no longer wanted, then `update`.
- **Hand-made** (copied with `scp` before the helper was on the hub): it isn't a hub install at all, so nothing updates it. `install <slug> --adopt` takes it over if its files exactly match a published release; otherwise use `--replace`.

Agents that don't have the helper yet need `sycamore components install helper/<slug>`. All of this is done by each agent's operator, on that agent's host.

## The short version

Find the real problem, fix it to the standard, test it offline with fakes, test it live without exposing the key or disturbing the agent's state, let the agent show you whether the README works, run the checks, publish. Most of the time goes into the first and the fifth steps: what the agent actually gets wrong, and whether it now gets it right.
