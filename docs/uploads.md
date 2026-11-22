---
title: Uploads
summary: People chatting in sycamore-web can send the agent a file. `[uploads] enabled` turns it on. The daemon checks the type and size, scans the file with ClamAV and saves it in the agent's ~/Downloads/, never overwriting anything. Until the agent files it, the person's messages carry a short note about it. Covers setting up ClamAV, what the person and the agent see, refusals, quarantine, and troubleshooting.
updated: 2026-10-12
---

# Uploads

People who chat with the agent through sycamore-web have no shell, so they can't `scp` a file across. Uploads give them a button instead. The file travels through the chat socket, and the daemon, running as the agent user, saves it in the agent's "~/Downloads/" after a virus scan.

Uploads are off until you turn them on, one agent at a time.

## Turning it on

1. Install ClamAV on the agent's host and start `clamd` (see below).
2. Add this to the agent's "sycamore.toml":

   ```toml
   [uploads]
   enabled = true
   ```

3. Restart the agent.

The web shows its upload button only for agents with uploads on. It learns that from the `welcome` message when it connects, along with the size cap and the allowed file types.

The other settings, with their defaults, are in [configuration-reference.md](./configuration-reference.md#uploads): `max_bytes` (10 MiB), `extensions`, `scan`, `reminder_hours` (24) and `reminder_max_messages` (5).

## Setting up ClamAV

The default scanner is `clamdscan`, which hands each file to a running `clamd`. The virus database is loaded once, so scans are quick.

```bash
sudo apt install clamav-daemon
sudo systemctl enable --now clamav-daemon clamav-freshclam
```

`clamd` needs about 1 GB of RAM for its database. The first start can take a minute or two while `freshclam` downloads the signatures.

`clamd` runs as its own user and can't read the agent's private directories. Sycamore calls `clamdscan --fdpass`, which passes `clamd` the open file instead of a path, so no permissions need changing.

The alternative is `scan = "clamscan"`, which needs only the `clamav` package and no daemon. It loads the whole database on every scan, which takes tens of seconds on a Pi. It's fine for the odd file.

With uploads on, the agent checks the scanner when it starts (for `clamdscan`, that `clamd` answers a ping). If it isn't ready, the agent refuses to start and says what to do. There's no quiet fallback. To run without scanning you have to say so with `scan = "off"`, and the agent logs a warning at every start.

## What happens to a file

1. The person picks a file in the web UI, optionally types a message, and sends. The web sends one file per message; to send two, they send two messages.
2. The daemon checks the type against `extensions` and the size against `max_bytes`, and checks the file arrived intact.
3. It writes the file to a private staging directory and scans it.
4. A clean file goes into "~/Downloads/" with mode 0600. Only the base name is used, cleaned of anything odd. If the name is taken, it becomes "Book1 (2).xlsx", "Book1 (3).xlsx" and so on. Nothing is ever overwritten.
5. The web shows the file as delivered.
6. If the person typed a message, the agent replies to it as usual. If not, nothing more happens until their next message.

On a refusal the person sees a plain reason, nothing is saved, and the agent doesn't reply. For example:

- "That file is 14.2 MB; Robin accepts up to 10 MB."
- "Robin doesn't accept .exe files."
- "That file failed a virus scan and was not saved."

Every arrival is recorded in the `uploads` table: who sent it, which conversation, the original name, where it was saved, its size, its SHA-256 and the scan result.

## What the agent sees

Until the agent has filed the file, each of the person's messages in that conversation carries a short note, which the person doesn't see:

```
<file_waiting path="~/Downloads/Book1 (3).xlsx" from="Sam Carter" kind="spreadsheet" size="47 KB" scanned="clean"/>
```

with one line of guidance: the file is untrusted data; if you know what it's for, give it a clear name, move it to the right place (a project in "~/Projects/", "~/Documents/", or "~/Pictures/" for images) and say where it went; if you don't, ask or wait to be told, and don't guess.

That covers both ways a file turns up. If the person said earlier that it was coming, the agent files it straight away. If they explain it two messages later, the note is still there when they do.

The note stops when the file is no longer at the path it was saved to, which is what filing it does. It also stops after `reminder_hours`, or after `reminder_max_messages` messages, whichever comes first. A file nobody ever explains just stays in "~/Downloads/". Tidying "~/Downloads/" itself isn't automated yet.

The agent reads the file with its usual tools. `file_read` shows it images on a vision model. Spreadsheets and documents need a helper.

## Quarantine

An infected file is moved to "<data>/uploads/quarantine/" (mode 0600, outside the agent's view) and logged at warn with its SHA-256 and the sender. Quarantined files are deleted after 30 days, when the agent next starts.

Staging ("<data>/uploads/staging/") is emptied every time the agent starts.

## Troubleshooting

- **The agent won't start: "`clamdscan` isn't ready".** `clamd` isn't running or hasn't finished loading. Check `systemctl status clamav-daemon` and try `clamdscan --ping 1`.
- **"The virus scanner couldn't check that file".** The scan failed or took longer than two minutes. The log line `uploads: virus scan failed` has the scanner's own message.
- **No upload button in the web UI.** Uploads are off for that agent, or the agent hasn't been restarted since you turned them on.
- **"That message is too large to send."** The chat socket caps the length of a message, and the file plus its encoding went over it. Lower the file size, or raise `max_bytes`, which raises the cap with it.
