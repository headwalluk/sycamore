---
title: Email send: msmtp
summary: "Sending mail through msmtp, a minimal SMTP client, wrapped by an email-send helper: installing it, the relay config, and the agent's side. Sycamore has no mail code of its own."
updated: 2026-11-26
---

# Email send: msmtp

Sycamore has no mail code of its own. The agent sends mail through a helper
that wraps `msmtp`, a minimal SMTP client that takes a message on stdin and
submits it to a relay. No queue, no daemon. The `email-send` helper adds
Markdown bodies and attachments. Sycamore doesn't ship it. If your agents use
sycamore-hub, install it with `sycamore components install email-send` (see
[components.md](../components.md)); otherwise build your own in
`~/helpers/email-send/`, as the
email-send walkthrough on the Sycamore website (<https://sycamore-ai.net/>) shows.

```
outbound:   agent → email-send helper → msmtp → provider SMTP relay
```

---

## Install

```bash
sudo apt install msmtp msmtp-mta
```

`msmtp-mta` adds a `/usr/sbin/sendmail` symlink so any program that looks for
the traditional Unix sendmail binary finds msmtp instead. **Installing it will
uninstall your existing MTA** (Exim, Postfix) if you have one. That's almost
always fine on a Sycamore-dedicated host.

```bash
msmtp --version
```

## Configure

Create `~/.msmtprc`:

```
defaults
tls            on
tls_starttls   on
tls_trust_file /etc/ssl/certs/ca-certificates.crt
auth           on
logfile        ~/.msmtp.log

account        default
host           mail.example.com
port           587
user           agent@example.com
password       your-password-or-app-password
from           agent@example.com
```

Lock it down. msmtp refuses to run against a world- or group-readable config:

```bash
chmod 600 ~/.msmtprc
```

A few things worth knowing:

- **Port 587 + STARTTLS** is the submission port. For implicit TLS on port 465,
  use `tls_starttls off`. Never port 25.
- **`logfile`** is optional but strongly recommended. Every send appends a line;
  without it, silent failures are genuinely silent.
- **`from`** must match an address the relay will accept from that account.
  Most providers require it to match `user`.

### Credential hygiene

Storing the password in plaintext behind `chmod 600` is a reasonable posture on
a single-user self-hosted box. If you'd rather not have it on disk, use
`passwordeval` to fetch it at call time:

```
# pass (gpg-backed):
passwordeval  pass show email/sycamore-smtp

# GNOME libsecret:
passwordeval  secret-tool lookup service msmtp user agent@example.com
```

One more moving part to configure, but the password never sits in a readable
file.

## Smoke test

```bash
printf 'Subject: msmtp test\nFrom: agent@example.com\n\nHello.\n' \
  | msmtp paul@example.com
```

No output and exit code 0 means the relay accepted it. Check `~/.msmtp.log`:

```
host=mail.example.com tls=on auth=on from=agent@example.com \
  recipients=paul@example.com smtpstatus=250 exitcode=EX_OK
```

`smtpstatus=250` confirms delivery to the relay. If the message doesn't arrive,
the problem is downstream (spam folder, greylisting) rather than msmtp.

## Common issues

**`authentication failed`**: wrong password, or your provider requires an App
Password for SMTP. Most providers that support 2FA require one.

**`TLS certificate verification failed`**: wrong `tls_trust_file` path for
your distro. Debian: `/etc/ssl/certs/ca-certificates.crt`. RHEL:
`/etc/pki/tls/certs/ca-bundle.crt`.

**`permission denied` on `~/.msmtprc`**: the file mode is too loose. Run
`chmod 600 ~/.msmtprc`.

**Silent success, nothing in inbox**: `smtpstatus=250` in the log means the
relay accepted it. Check the recipient's spam folder, or test with a second
address you control.

---

## Next

With msmtp configured, the agent can send Markdown emails with attachments
through the `email-send` helper. Its README, `~/helpers/email-send/README.md`,
covers usage. The agent reads it too.

For inbound mail, see [Email receive: mbsync + mu](mbsync-mu.md).
