---
title: Email receive: mbsync + mu
summary: "Receiving mail: mbsync copies IMAP to ~/Maildir on a timer and mu indexes it for a helper to read. Installing and configuring both, and how mail reaches the agent as untrusted content, never as a chat."
updated: 2026-11-26
---

# Email receive: mbsync + mu

Sycamore doesn't ship an in-process mail stack. Instead it rides on standard
Unix mail tooling and reads a local Maildir:

```
inbound:   provider IMAP → mbsync → ~/Maildir/ → mu index → helper → agent
```

Two programs to install and configure: `mbsync` (syncs IMAP to Maildir) and
`mu` (indexes the Maildir for fast search). Once they're running, a helper can
search and read mail without touching IMAP directly. New mail doesn't start
anything in Sycamore by itself: the agent looks when asked, or when a program
tells it to.

This walkthrough assumes a standard IMAP provider (port 993, implicit TLS,
username/password or App Password). For Gmail, Outlook, and Exchange, see the
provider-specific pages on the website.

---

## mbsync

### Install

```bash
sudo apt install isync ca-certificates
```

The package is `isync`; the binary is `mbsync`.

### Configure

Create `~/.mbsyncrc`:

```
IMAPAccount      primary
Host             mail.example.com
Port             993
User             agent@example.com
Pass             your-password-or-app-password
TLSType          IMAPS
CertificateFile  /etc/ssl/certs/ca-certificates.crt

IMAPStore        primary-remote
Account          primary

MaildirStore     primary-local
Path             ~/Maildir/primary/
Inbox            ~/Maildir/primary/INBOX
SubFolders       Verbatim

Channel          primary
Far              :primary-remote:
Near             :primary-local:
Patterns         *
Create           Near
Expunge          None
SyncState        *
```

Lock it down:

```bash
chmod 600 ~/.mbsyncrc
```

Create the Inbox skeleton before the first run:

```bash
mkdir -p ~/Maildir/primary/INBOX/{cur,new,tmp}
```

### First sync

```bash
mbsync -V primary
```

The summary line at the end shows what was pulled: `Near: +7 *0 #0 -0` means
7 messages downloaded. `Expunge None` means deletions aren't propagated yet: a
safe default until you're confident the setup is working.

Once you're happy, switch to `Expunge Both` in the Channel block to keep
deletions in sync with the server.

### Periodic sync via systemd timer

`~/.config/systemd/user/mbsync.service`:

```ini
[Unit]
Description=Sync IMAP mail to local Maildir

[Service]
Type=oneshot
ExecStart=/usr/bin/mbsync --all
ExecStartPost=/usr/bin/mu index
```

`~/.config/systemd/user/mbsync.timer`:

```ini
[Unit]
Description=Sync IMAP mail every 5 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
```

Enable it:

```bash
systemctl --user daemon-reload
systemctl --user enable --now mbsync.timer
```

`mu index` is chained onto the service rather than run on its own timer. It
only has work to do when mbsync has fetched something new.

### Keep the timer running after logout

By default, systemd user services stop when you log out. Enable linger so the
timer keeps firing:

```bash
sudo loginctl enable-linger your-agent-user
```

One-time setup; persists across reboots.

---

## mu

### Install

```bash
sudo apt install maildir-utils
```

### Initialise and index

```bash
mu init --maildir=~/Maildir/primary
mu index
```

The index lives under `~/.cache/mu/xapian`. It's a derived artefact. If you
ever need to rebuild it, just re-run `mu init` and `mu index`.

### Sanity check

```bash
mu find subject:test | head
```

One message per line: `<date> <from> — <subject>`. If results come back, the
index is working.

---

## Common issues

**Auth failure**: most providers require an App Password for IMAP rather than
your account password. Generate one in your provider's security settings.

**`UIDVALIDITY mismatch`**: the remote folder was reset (provider rebuilt its
index, or you restored from backup). Wipe the affected local folder and resync.

**`mu: maildir is not a subdirectory`**: the path passed to `mu init` doesn't
have a `cur/new/tmp` triplet. Check the path with `ls` first.

**Timer works while logged in, stops after logout**: you forgot `loginctl
enable-linger`. See above.

---

## Next

With mbsync and mu running, the agent can search and read mail through a
helper. Sycamore doesn't ship one. If your agents use sycamore-hub, the
`email-maildir` helper is published there. It wraps `mu`, and `sycamore
components info email-maildir` shows what else it needs (see [components.md](../components.md)).
Otherwise build your own `email-receive` helper that wraps `mu`, as the
email-receive walkthrough on the Sycamore website (<https://sycamore-ai.net/>) shows.
