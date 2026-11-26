---
title: Email setup
summary: "How an operator gives an agent email: sending through msmtp, receiving through mbsync and mu, or Himalaya for both (draft). Sycamore has no mail code; helpers wrap these tools."
updated: 2026-11-26
---

# Email setup

Sycamore has no mail code of its own. An agent sends and reads mail through helpers that wrap standard tools, and inbound mail reaches it only when it reads the mailbox on purpose, as untrusted content, never as a chat. These pages are for the operator setting that up; [`training/email.md`](../training/email.md) is the manual for the agent.

- **[msmtp-send.md](./msmtp-send.md)**: sending through a relay with `msmtp`.
- **[mbsync-mu.md](./mbsync-mu.md)**: receiving with `mbsync` (IMAP to `~/Maildir`) and `mu` (the index).
- **[himalaya.md](./himalaya.md)**: Himalaya for both. A draft, not tested end to end, so prefer the two above.
