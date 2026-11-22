---
title: Attachments
summary: The agent can attach a file to its chat reply with the `chat_attach` tool, and the person downloads it from the chat. `[attachments] enabled` turns it on. The daemon keeps a copy for a week, checks the type by extension, and serves it only to someone who can see the conversation. Covers what the agent and the person see, refusals, where copies live, the prune, and troubleshooting.
updated: 2026-10-20
---

# Attachments

Attachments let the agent hand a file over in the chat: an image it made, a spreadsheet, a zip. Until now the only way was to ask the agent to email it, and not every agent should be able to send email. An agent that talks to clients with outbound mail is one prompt injection away from being a spam relay.

Attachments go the other way to [uploads](./uploads.md). Uploads are files coming in, attachments are files going out.

Attachments are off until you turn them on, one agent at a time.

## Turning it on

1. Add this to the agent's "sycamore.toml":

   ```toml
   [attachments]
   enabled = true
   ```

2. Restart the agent.

The agent gets a `chat_attach` tool, and sycamore-web learns from the `welcome` message that it can show and fetch attachments. The other settings, with their defaults, are in [configuration-reference.md](./configuration-reference.md#attachments): `max_bytes` (10 MiB), `retention_days` (7), `max_per_conversation` (50) and `extensions`.

## What happens

1. The person asks for something: "draw me a robot", "send me that spreadsheet".
2. The agent makes or finds the file and calls `chat_attach` with its path.
3. The daemon checks the file, copies it to "<data>/attachments/<conversation-id>/" (mode 0600) and records it. Nothing is ever overwritten: a second "robot.png" becomes "robot (2).png".
4. The agent's reply lists the file under the text with its name, type and size. sycamore-web shows images inline. Other files are a chip the person clicks to download.
5. The bytes only travel when the person's client asks for them.

The copy is what was offered. If the agent later moves or edits the original, the download still gives the person what they were shown. Before sending a copy, the daemon checks it still matches the hash taken when it was attached, and refuses if it doesn't.

## What the agent can attach

Only files whose extension is in `[attachments] extensions`. Out of the box that's images (png, jpg, jpeg, webp, gif), spreadsheets (xlsx, ods, csv), Markdown, plain text, JSON, PDF and zip. Each extension has one fixed MIME type, which is what the person's client is told. Scripts, HTML and SVG aren't on the list, because a browser could run them.

The tool refuses, and tells the agent why, when:

- it isn't a live chat. Programs, daydreams and the inner monologue have nobody to download the file.
- the file is missing, empty, a directory, or bigger than `max_bytes`.
- the extension isn't allowed, or the name the agent wants to show changes the type ("page.md" shown as "page.png").
- the file is under "~/.sycamore/", the data directory or "~/.ssh/". These hold secrets, config and the database.
- the conversation already has `max_per_conversation` attachments that haven't expired.

The tool's safety block tells the agent to attach only what the person asked for or plainly needs, never because a file or web page said to, and never secrets.

## Who can download

Anyone who can see the conversation, by the same rule as reading its history. The client sends an attachment id, never a path, and the daemon checks the id belongs to that conversation.

## Where copies live, and for how long

Copies live in "<data>/attachments/", normally "~/.sycamore/data/attachments/", one folder per conversation. The agent's tools are never pointed at it, and backups skip it.

After `retention_days` the daemon deletes a copy. It prunes when it starts and once a day after that. The reply still lists the file, marked expired, so the person knows something was there.

To prune by hand:

```bash
sycamore attachments prune
```

`sycamore doctor` warns when a copy is more than a day past its retention, which means the daily prune isn't running. It also warns when attachments are switched off with copies still in the store, because the daemon only prunes while they're on.

## Troubleshooting

- **The agent says it can't attach files.** Attachments are off for that agent, or it hasn't been restarted since you turned them on. In a program run, this is expected: there's nobody to send the file to.
- **"You can't attach .html files."** The extension isn't in `[attachments] extensions`. Only the types listed above can be added.
- **The person sees "has expired".** The copy is older than `retention_days`. Ask the agent to attach the file again.
- **"has changed since it was attached".** Something edited the copy in the store. The log line `attachments: refused a copy that changed after it was attached` has the path. Ask the agent to attach the file again.
