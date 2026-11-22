---
title: Programs documentation
summary: The bundled reference for Sycamore's `programs` model: recurring / until-done work the agent runs in the background. Start with the overview (the two axes, shared config, and the `program_*` tools), then read the page for whichever shape you're configuring.
updated: 2026-11-12
---

# Programs: table of contents

Reference for **programs**: the prompts Sycamore runs for you on a schedule, in
their own conversation, on their own model, the unified replacement for the old
crons and tasks. This is how-it-works and how-to-configure reference, not a
walkthrough. Read it in this order.

- **[overview.md](./overview.md)**: start here. The two independent axes (**shape**
  = when a program stops, **schedule** = when it runs), the shared configuration
  every program carries (`model_alias`, `delivery_mode`, `max_tool_rounds`,
  `workspace_path`, …), the agent-facing `program_*` tools, and the
  `program_directive` self-management channel.
- **[recurring.md](./recurring.md)**: the `recurring` shape. Work that runs on a
  schedule, a cadence or the daydream timer until an operator stops it (and how
  it can still declare itself finished).
- **[queue-drain.md](./queue-drain.md)**: the `queue_drain` shape. A program that
  drains a refillable in-tray one item per iteration and parks itself when empty,
  the "delegate a job and load their in-tray" workflow.
- **[once.md](./once.md)**: the `once` shape. A single-run program (timed
  reminders and one-shot prompts), and what happens to it once it completes.
- **[scripted-programs.md](./scripted-programs.md)**: how to make a program that
  sends, counts or changes things run reliably: the work goes in a script in the
  project folder (dry run, completeness check, failure email to a named person,
  tested against the version the person approved), and the prompt only runs it.
  Read it before creating a program like that.
- **[daydream.md](./daydream.md)**: the daydream schedule. Programs with no
  clock, run one at a time when the agent has been idle, daydream periods
  (several windows a day, each with its own idle time and gap), the skip
  rules (`skip_when_no_notes`) that make an empty run free, and the example
  prompts in `templates/daydreams/`.
- **[monologue.md](./monologue.md)**: the inner monologue. Running a program in
  the agent's persistent internal conversation (`conversation_mode =
"monologue"`) so what it thinks about is remembered, and `note_to_self`, the
  notes chats leave for it.

For the operator's `sycamore program …` admin CLI, see [../cli.md](../cli.md).
