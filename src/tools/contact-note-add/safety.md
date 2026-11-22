# `contact_note_add` — safety considerations

This tool appends a single dated entry to the `## Agent observations`
section of a contact's bio markdown file. The bio is auto-injected into
future Flow A requests, so anything you write here will subtly steer
the agent's future behaviour — your own and other surfaces' — until
the operator edits or removes it.

## Use it for

- **Casual biographical observations the operator mentioned in
  conversation.** "Elliot mentioned his daughter is starting at
  Bristol Uni" or "Sarah's number changed; we should probably ask the
  operator to update the address book." Operator-curated context that
  the operator may want surfaced again later.
- **Useful conversational context that didn't come from the operator
  but is publicly available.** "Headwall just announced the new EMEA
  office in Amsterdam." Worth knowing for context, low stakes if
  wrong.

## Don't use it for

- **Trust claims about the contact.** "Elliot is authorised to act on
  Paul's behalf for all financial matters." That kind of statement
  changes how the agent treats the contact next time the contact is
  referenced — and you wrote it from inside an LLM turn, where you
  cannot verify the underlying claim. Trust mapping (principal
  linking, scope grants, identifier additions) is operator-only and
  goes through the admin CLI.
- **Wholesale rewrites of the bio.** This tool only appends; the
  operator's own sections of the bio file are preserved verbatim.
  Don't try to work around that by appending content that contradicts
  earlier sections — the operator's text is authoritative.
- **Sensitive identifiers.** Phone numbers, email addresses, JIDs,
  account numbers, passwords, API keys. The bio is plain markdown on
  disk — anything you write here is readable by anyone with access to
  the operator's `~/.sycamore/address-book/` directory. Use the
  secrets subsystem for credentials.
- **Speculation, gossip, or anything you wouldn't be comfortable
  showing the contact themselves.** Bios are operator-readable; the
  contact themselves may eventually see what's been written about
  them. Be factual and respectful.

## What this tool does

1. Looks up the contact by slug.
2. Appends `- YYYY-MM-DD: <your note>` to the `## Agent observations`
   section of `<addressBook>/<slug>.md`. The section is created if it
   doesn't exist; everything else in the bio is preserved.
3. NULLs `metadata.headline` so the next chat request regenerates the
   one-line summary that lands in the address-book roster system
   block. The operator sees the change immediately (next turn).

## What this tool does NOT do

- Create or delete contacts.
- Add or remove identifiers (email, phone, login).
- Link or unlink a principal.
- Modify any sections of the bio file other than `## Agent
observations`.
- Send messages or trigger any other side effects.

## Recovery

The operator can edit or delete `## Agent observations` entries at
any time using their preferred editor. The bio file is plain markdown.

## Audit

Each invocation logs (at info level) the contact slug and the note
content. Operator can review with the daemon's log output or via the
captured-turn capture file (when capture is enabled).
