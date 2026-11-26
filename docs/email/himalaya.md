---
title: Email: Himalaya (draft)
summary: "Draft, not tested end to end: Himalaya as a single-tool alternative to mbsync, msmtp and mu for sending and receiving."
updated: 2026-11-26
---

# Email: Himalaya

> **Draft**: this walkthrough hasn't been tested end-to-end. Treat it as a
> starting point. If you work through it and find gaps, corrections are welcome.

[Himalaya](https://github.com/pimalaya/himalaya) is a CLI email client that
handles both send and receive in a single tool. If you'd rather not configure
`mbsync`, `msmtp`, and `mu` separately, Himalaya is a reasonable alternative:
one config file, one binary.

The tradeoff: Himalaya is less battle-tested than the individual tools, and its
config format has changed across versions. The `mbsync` + `msmtp` + `mu` stack
is more predictable for production use.

---

## Install

Himalaya isn't in the Debian repos. Install via the upstream installer script,
or download a binary from the [releases page](https://github.com/pimalaya/himalaya/releases):

```bash
# Binary install (adjust version and arch as needed):
curl -L https://github.com/pimalaya/himalaya/releases/latest/download/himalaya-aarch64-unknown-linux-musl.tar.gz \
  | tar -xz -C ~/.local/bin/
```

Confirm it's on your PATH:

```bash
himalaya --version
```

## Configure

Himalaya uses a TOML config at `~/.config/himalaya/config.toml`. A minimal
single-account setup:

```toml
[accounts.default]
email = "agent@example.com"
display-name = "Sycamore"
default = true

[accounts.default.incoming]
type = "imap"
host = "mail.example.com"
port = 993
encryption = "tls"
login = "agent@example.com"
auth.type = "password"
auth.raw = "your-password"

[accounts.default.outgoing]
type = "smtp"
host = "mail.example.com"
port = 587
encryption = "start-tls"
login = "agent@example.com"
auth.type = "password"
auth.raw = "your-password"
```

Lock it down:

```bash
chmod 600 ~/.config/himalaya/config.toml
```

> **Note:** Himalaya's config format has changed between major versions. If the
> above doesn't parse, check `himalaya --help` or the upstream docs for your
> installed version.

## Smoke test

List your inbox:

```bash
himalaya list
```

Send a test message:

```bash
himalaya send -- --to paul@example.com --subject "Himalaya test" <<< "Hello."
```

## Sycamore integration

Himalaya doesn't produce a local Maildir or Xapian index, so it doesn't
work with a helper that reads a Maildir or wraps `mu` (the `email-receive`
helper from the walkthrough, say). If you want
Sycamore to search and retrieve mail, you have two options:

1. Use the `mbsync` + `mu` stack for inbound, and Himalaya only for sending.
2. Invoke Himalaya directly via `shell_exec` for ad-hoc queries.

Option 1 is cleaner for automated workflows. Option 2 is fine for occasional
manual use.

---

## See also

- [Email receive: mbsync + mu](mbsync-mu.md)
- [Email send: msmtp](msmtp-send.md)
- [Himalaya documentation](https://pimalaya.org/himalaya/)
