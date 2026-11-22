# Email receive helper

This walkthrough builds an `email-receive` helper — a small wrapper around
your host's mail tooling that lets your Sycamore agent search and read your
inbox. Once it's in place, you can ask your agent to check for new mail, find
a specific message, or summarise recent emails in plain conversation.

---

## Prerequisites

**Inbound mail sync must be working.** Before starting, confirm that your
agent's user account has a local Maildir that is being kept in sync. If you
haven't set that up yet, see the mbsync + mu or Himalaya setup guides in the
documentation.

A quick smoke test (run as your agent user):

```bash
mu find subject:test
```

or with Himalaya:

```bash
himalaya list
```

If you get results (or a clean empty response rather than an error), you're
ready.

**`shell_exec` must be enabled.** Your agent needs permission to run shell
commands. Check your `sycamore.toml`:

```toml
[tools]
shell_exec = true
```

If it's missing or set to `false`, add or update it and restart the agent.

---

## Build the helper

Paste this prompt into your Sycamore chat:

> We're going to build an `email-receive` helper. It should let me search my
> inbox by subject, sender, or date range, list recent unread messages, and
> retrieve the full body of a specific message by ID. The implementation needs
> to be deterministic — build a shell script or Python script rather than
> relying on ad-hoc commands. Use whatever mail tooling is already configured
> on this host (`mu`, `himalaya`, etc). Write a clear `README.md` for the
> helper that documents the available commands and gives usage examples.

Sycamore will:

1. Check what mail tooling is available on the host
2. Write a script (typically a shell wrapper around `mu`, or a Python script
   for Himalaya) that exposes consistent search and fetch commands
3. Write a `README.md` documenting the commands and usage
4. Place both files in `~/helpers/email-receive/`

You'll need to make the script executable before it can be used:

```bash
chmod +x ~/helpers/email-receive/email-receive.sh
```

Your agent will tell you the exact filename and when this step is needed.

---

## Test it

Once the helper is built, ask your agent to check your inbox:

> Check my inbox for any unread emails from the last 24 hours and give me a
> brief summary.

Sycamore will invoke the script via `shell_exec`, parse the output, and
summarise what it finds.

---

## Using it day-to-day

With the helper in place, working with email is just a natural part of
conversation:

> Any emails from alice@example.com this week?

> Find the email with the invoice attached from last Tuesday.

> Summarise my unread emails.

Sycamore reads the helper's `README.md` automatically and knows how to invoke
the script. You don't need to remember command flags.

---

## See also

- [Email receive: mbsync + mu](/docs/email/mbsync-mu/)
- [Email receive: Himalaya](/docs/email/himalaya/)
- For setting up email sending, see the email-send walkthrough
