# Email send helper

This walkthrough builds an `email-send` helper — a small Python script that
lets your Sycamore agent send emails programmatically. Once it's in place,
you can ask your agent to send an email in plain conversation and it will
handle the rest without improvising shell one-liners each time.

---

## Prerequisites

**Outbound mail must be working.** Before starting, confirm that your agent's
user account can send email from the command line. If you haven't set that up
yet, see the msmtp or Himalaya setup guides in the documentation.

A quick smoke test (run as your agent user):

```bash
echo "test" | msmtp you@example.com
```

or with Himalaya:

```bash
himalaya send -- --to you@example.com --subject "test" <<< "test"
```

If that works, you're ready.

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

> We're going to build an `email-send` helper. It should be able to send an
> email with a plain text or markdown body, optional file attachments, and
> support for To, CC, BCC, and a configurable From address (defaulting to
> `agent@example.com`). The implementation needs to be deterministic — build
> a Python script rather than relying on shell one-liners. Use whatever
> sending tool is already configured on this host (`msmtp`, `himalaya`, etc).
> Write a clear `README.md` for the helper that documents the script's
> arguments and gives a usage example.

Sycamore will:

1. Check what mail tooling is available on the host
2. Write a Python script (typically `email-send.py`) that constructs a MIME
   message and pipes it to the sending tool
3. Write a `README.md` documenting the arguments and usage
4. Place both files in `~/helpers/email-send/`

You'll need to make the script executable before it can be used:

```bash
chmod +x ~/helpers/email-send/email-send.py
```

Your agent will tell you when this step is needed.

---

## Test it

Once the helper is built, ask your agent to send a test:

> Send a test email to me at you@example.com with the subject "Helper test"
> and a short body confirming the email-send helper is working.

Sycamore will invoke the script via `shell_exec` and report back whether it
succeeded.

---

## Using it day-to-day

With the helper in place, sending email is just a natural part of conversation:

> Email paul@example.com the summary we just wrote, with the report attached.

> Send a draft of that blog post to the team — CC alice@example.com.

Sycamore reads the helper's `README.md` automatically and knows how to invoke
the script. You don't need to specify flags or paths.

---

## See also

- [Email send: msmtp](/docs/email/msmtp-send/)
- [Email send: Himalaya](/docs/email/himalaya/)
- For setting up email receive, see the email-receive walkthrough
