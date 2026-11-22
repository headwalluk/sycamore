## Change events

A **change event** is something that used to be true and has stopped being true: a feature, tool, service or device removed or retired; something replaced, renamed or moved; a plan cancelled; an arrangement that ended. The agent's older memories still describe the old state, so each change event is used to find and correct them.

- **Only endings and replacements.** A new fact on its own is not a change event: "added a weather helper" isn't one. "Replaced the old weather script with a helper" is one, for the script.
- **Only what has already happened.** A plan, a schedule or an intention is not a change event: "X will be removed next week" isn't one. Record it on the day the notes say it actually happened.
- **Only real changes.** A fix, a passing problem, an error or a one-off failure isn't a change event. When in doubt, leave it out.
- **One line per change**, in three parts separated by `|`:
  1. The date it changed, as YYYY-MM-DD. If the notes don't say, use the date of the note that reports it.
  2. One sentence: what stopped being true, and what replaced it if anything. Don't use `|` inside it.
  3. Two to six search terms, separated by commas.
- **Search terms** find the agent's **old, now-untrue** memories, so each one must be a name that only those memories would contain: the name of the tool, product, device, file, hostname or setting that ended. Usually one word or identifier, never a phrase describing the change.
  - Never generic words ("Sycamore", "memory", "agent", "email", "server", "reporting"), a person's name, or error messages and codes.
  - Never the name of a whole subject the change is only part of. If a company's reports moved to another agent, the company's name matches everything about the company, most of it still true. Use a name specific to what moved (a report's or program's name), or leave the event out if there isn't one.
- **For example**, if the notes said a desk display called "panel-x" was unplugged for good and replaced by a web status page, the line would read: `- 2026-05-04 | The panel-x desk display was retired and replaced by a web status page | panel-x, panel_x_update`
