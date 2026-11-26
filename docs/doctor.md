---
title: sycamore doctor
summary: The health check. `sycamore doctor` reads an agent's config and setup and says what's wrong and how to fix it, without changing anything. Covers when to run it (after every upgrade), what each group of checks looks at (config, settings, runtime, the systemd services, database, identity and SOUL.md placeholders, memory upkeep, backups, helpers, context TOCs, attachments, editor leftovers, leftovers), the --since, --all, --live and --json options, the exit statuses, and why it still runs when the config is too broken for the daemon to start.
updated: 2026-11-26
---

# sycamore doctor

`sycamore doctor` checks an agent and tells you what's wrong with it, and how to fix each thing. It reads; it never writes. Run it as the agent user, like every other admin command.

```
$ sycamore doctor
Sycamore 1.0.4

Config
  ✓ /home/zee/.sycamore/sycamore.toml is mode 0600
  ✓ it parses, and every setting Sycamore checks is valid
  ✓ the daemon's config loads

Settings
  ! [memory.consolidation] threshhold_tokens isn't a setting, so it's ignored (did you mean threshold_tokens?)
      fix: rename it to threshold_tokens
  · added in 0.64.0, using defaults: [uploads] max_bytes, [uploads] extensions
...
0 errors, 1 warning.
```

Each line is one check: `✓` fine, `!` a warning, `✗` an error, `·` information, `-` skipped. Anything that isn't fine gets a `fix:` line, usually a command to copy.

## When to run it

- **After every upgrade.** New settings appear, old ones retire, and occasionally a migration needs running by hand. `doctor` lists all three.
- **When something seems off.** Memory not updating, a helper the agent can't see, a model alias that fails.
- **Before you start the daemon on a new node.** It catches a world-readable config, a missing principal or a provider with no key before the daemon refuses to start.

## What it checks

| Group                | What it looks at                                                                                                                                                                                                                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Config**           | `~/.sycamore/sycamore.toml` exists and is mode 0600 or 0400; it parses; Sycamore accepts every setting it validates; and the daemon's own config loader accepts it. That covers the config file only: checks the daemon makes later at startup (model aliases, the `[tools] enabled` names, the secrets store) are in the other groups or show in the journal. |
| **Settings**         | Every setting in the file against the list of real ones: unknown names (with "did you mean"), retired and deprecated ones, and ones that are accepted but do nothing. Then the settings added in the last three minor versions that you haven't set (early in a major version, 1.0 to 1.2, every setting added in that major).                                 |
| **Runtime**          | Node is new enough. Every model alias leads to a provider that's configured: a built-in one with an `api_key`, or a local one with a `base_url`.                                                                                                                                                                                                               |
| **Service**          | What systemd will actually run for the daemon, dream and housekeeping services, drop-ins included: the `ExecStart` command exists, `PATH` can find `node`, and `PATH` includes `~/.local/bin` (when you have one) and the directory of the `sycamore` commands. Skipped without a systemd user instance.                                                       |
| **Database**         | The SQLite file exists, belongs to the agent user, and has every migration applied. Whether other users on the host could read it.                                                                                                                                                                                                                             |
| **Identity**         | There's an operator principal, it has a contact, and the chat socket's directory is set up for other users to connect. Whether the daemon is listening. Whether `SOUL.md` still has a template placeholder ("Edit this section"), whose example the agent would read as fact. Whether the `[profile].avatar` image exists and is one the daemon accepts.       |
| **Memory upkeep**    | The dream and housekeeping timers, and whether housekeeping files what the dream writes (`core` and `long_term` in `[housekeeping] targets`). A stale `dream.lock`. Change events that failed. Whether a monologue program reads the inner monologue's notes, with the command to set one up from the bundled prompt.                                          |
| **Backups**          | With `[backup] dir` set, when the last backup ran, and whether anything schedules them. A new install sets `dir`, but nothing runs backups until housekeeping takes the `backup` target or you add a cron job (see [`backup.md`](./backup.md#scheduling-it)). A backup more than 36 hours old is a warning, with the missing steps.                            |
| **Context TOCs**     | Each `TOC.md` injected into every request (Sycamore's own docs index, then your `[context_toc] dirs`) fits the `max_tokens_per_toc` budget. One that doesn't has its end cut off in every request. The docs index checked is the copy made when the daemon last started.                                                                                       |
| **Helpers**          | Every helper's README.md or SKILL.md frontmatter parses. A helper whose frontmatter doesn't parse is invisible to the agent.                                                                                                                                                                                                                                   |
| **Editor leftovers** | Backup (`SOUL.md~`) and auto-save (`#core.md#`) files your editor left in `~/.sycamore` and helpers, and whether housekeeping's `tempfiles` target is clearing them. A copy of `sycamore.toml` that other users can read is an error, because it holds the same keys as the real one.                                                                          |
| **Attachments**      | Copies in the attachment store more than a day past `[attachments] retention_days`, which means the daily prune isn't running, and copies left behind with attachments switched off. Files in the store with no record, and records whose copy went before it expired.                                                                                         |
| **Leftovers**        | Files and database rows left by subsystems Sycamore no longer has, such as WhatsApp's session files and open WhatsApp conversations.                                                                                                                                                                                                                           |

### Typos

Older config sections ignore a setting they don't recognise, without a word. `threshhold_tokens = 40000` simply has no effect, and the agent runs on the default. `doctor` is where those show up, with the nearest real name. For now they're warnings; a later release will make the daemon refuse them.

### What's new since your last upgrade

`doctor` lists the settings you haven't set, grouped by the version that added them, newest first. Most defaults are right, so this is information. A few settings are ones every operator should decide about (`[uploads] enabled`, `[housekeeping] targets`, `[backup] dir`), and those are warnings until you set them, either way.

By default it looks back three minor versions, or to the start of the major version for 1.0 to 1.2. `--since 0.60.0` looks back to a version you choose; `--all` lists every setting you haven't set.

## Options

| Option              | Effect                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `--since <version>` | List unset settings added after this version                                                                                   |
| `--all`             | List every unset setting                                                                                                       |
| `--live`            | Also send one tiny real request to each provider, through `sycamore model test`. Costs a fraction of a penny and a few seconds |
| `--json`            | Print the results as JSON, for a script                                                                                        |

## Exit status

| Status | Meaning                          |
| ------ | -------------------------------- |
| 0      | No errors. There may be warnings |
| 1      | At least one error               |
| 2      | `doctor` itself couldn't run     |

## It runs when the daemon won't

The daemon checks its config the moment it starts and stops on the first problem, which is right for the daemon and no help when you're trying to find out what the problem is. `doctor` is built differently: it reads the config in stages and reports where each one fails, and it never stops part-way. When it checks whether the daemon's config loads, it does that in a separate short-lived process and shows you the daemon's own error.

So with a config that's missing, world-readable, broken TOML or full of bad values, you still get a full report.

## Related

- [configuration-reference.md](./configuration-reference.md): what every setting does.
- [cli.md](./cli.md): the rest of the admin CLI.
