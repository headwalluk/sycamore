---
title: Scripted programs
summary: How to turn a report or job someone has approved into a program that runs reliably on its own: a script in the project folder that does the work, a dry run, a completeness check, a failure email to a named person, a test against the approved version, and a short program prompt that runs the script once. For any recurring program that sends something, counts something or changes data.
updated: 2026-11-16
---

# Scripted programs

A program's prompt is read fresh on every run, by a model that doesn't remember the last one. That's fine for a reminder or a digest. It isn't fine for a monthly sales report that goes to someone's inbox with nobody checking it first. Ten steps of instructions get followed slightly differently each month, the arithmetic is done in the model's head, and when something breaks the only record is a reply nobody reads.

So when a program matters, the work goes in a **script**, and the program just runs it. The script does the same thing every time, does its sums in code, checks its own data, and tells a person when it fails.

## When to script it

Script it when a recurring program does any of these:

- **Sends something** to someone: a report, a spreadsheet, a summary email.
- **Counts or adds up** anything: orders, sales, answers, percentages.
- **Changes data**: tags, prices, stock, records.

A reminder, a morning digest or a daydream can stay as a prompt. If a wrong answer would embarrass you or cost someone money, script it.

## The method

### 1. Get it right once, by hand, with the person

Don't automate a report nobody has seen. Build it once in a chat, with the person who asked, and change it until they say it's right. That approved version is your specification and your test. Keep it in the job's project folder.

While you're there, ask two questions you'll need later:

- **Who should hear about it if a run fails?** Usually the person who asked. Write their address down.
- **Should each run go straight out, or to them first?** Respect the answer, and write it down.

### 2. Write the script in the project folder

Put it in the job's own folder under `~/Projects/`, with a short `README.md` saying what it does, what it reads and who it emails. It's the job's script, not a helper.

**Hand the writing to a coding agent if you can.** People rely on these scripts, so if one of your helpers hands work to a coding agent (the `coding` helper, say), use it. The approved version from step 1 is most of the brief: add the rules below, the helper's commands and options, and made-up sample data in the right shape (never the real data). Then check what comes back against the approved version yourself, as step 7 says. If you have no such helper, write the script yourself, following the same rules.

- **Do the work in code.** Filtering, grouping, totals, percentages, currency handling: all of it in the script, from a file the helper wrote (`--csv`, say), never in your reply.
- **Work out its own inputs.** "Last month" is worked out by the script from today's date, not typed into the prompt.
- **Use absolute paths**, built from `$HOME`. A program's working directory isn't guaranteed.
- **Take secrets from the environment.** Name the variables the helper expects (`SHOP_USER`, say) at the top of the script, and pass them with `shell_exec`'s `secrets` map. Never write a secret into the script or the prompt. If a helper changes how it signs in, this is the line to update.
- **Keep the judgement calls in a data file.** Grouping rules, product exceptions and thresholds go in a small JSON file beside the script. Changing a rule then doesn't mean changing code.

### 3. Read everything, and check you did

Read the whole period in one go where the helper allows it, and check the helper says the read was complete. Many helpers report this (a `complete` flag, a row count). If it wasn't complete, stop. A report built on part of the data looks just as finished as a right one, and nobody can tell.

### 4. Give it a dry run

Add a `--dry-run` flag that does everything except the final send or write: it reads the data, builds the file, and builds the email without sending it. You'll use it to test now, and to check the script again whenever something changes.

### 5. Fail loudly, and tell a person

The program's reply sits in a conversation nobody reads, so it can't be the alarm.

- **Stop at the first problem.** Don't carry on with a missing file, a short count or a warning from a helper.
- **Never send a partial result.** No report is better than a wrong one.
- **Say where it stopped.** Print one line, `FAILED at: <step>`, and keep track of the step name as the script goes so the line is accurate.
- **Email the named person from the script itself**, in a sentence or two: which report, which step, and that they can ask you about it. Leave customer data out of it. Skip this email on a dry run.

### 6. Tidy up after itself

Files holding people's details (raw exports, working CSVs) are deleted once the script has used them. Keep the finished output and the counts.

### 7. Test it before you schedule it

1. **Dry run on the last period**, the one the person approved. The figures must match the approved version. If they don't, find out why before going further.
2. **Make it fail on purpose.** Run the dry run without the secrets, and check it stops at the right step with a clear `FAILED at:` line.
3. **Show the person the dry-run result** (the file, and the email that would go), and get their yes.

### 8. A short program prompt

The prompt runs the script and reports back. Nothing else. Use `model_alias = "fast"` and `delivery_mode = "silent"`. The run's time is bounded by `shell_exec`'s `timeout_seconds` on the script's call (and the program's tool-round cap), so set that above the script's own timeout; `max_iteration_seconds` isn't enforced.

```text
Run the monthly sales report for last calendar month. Do exactly this and nothing else:

1. Call shell_exec with command: bash ~/Projects/acme/monthly-sales/run.sh
   and secrets: {"SHOP_USER": "acme_shop_user", "SHOP_PASS": "acme_shop_password"}
   Use a timeout of 600 seconds.
2. If it worked, reply with one line: the month covered, the headline figure, and who it was sent to.
3. If it failed, reply with the "FAILED at:" line. The script has already emailed the person who looks after this report. Don't retry, don't edit the script, and don't send anything by hand.
```

### 9. Check the first real run

Put a note in the project folder to look at the first real output, and ask the person whether it arrived and looked right.

## Changing it later

- **Change the script, not the prompt.** Then dry-run it against the approved version again.
- **When a helper is updated**, re-read its README, then dry-run every script that uses it. Sign-in changes are the usual way scheduled jobs break.
- **When a run fails**, fix the cause, dry-run, and tell the person it's sorted.

## A skeleton

A starting point in bash. The same shape works in Python.

```bash
#!/usr/bin/env bash
# Monthly sales report for Acme: reads last month's orders, builds the
# spreadsheet, emails sales@acme.example. Usage: run.sh [--dry-run]
# Needs env: SHOP_USER, SHOP_PASS (shell_exec secrets).
set -euo pipefail

DRY_RUN_FLAG=""
if [[ "${1:-}" == "--dry-run" ]]; then DRY_RUN_FLAG="--dry-run"; fi

JOB_DIR="${HOME}/Projects/acme/monthly-sales"
MONTH_START=$(date -d "$(date +%Y-%m-01) -1 month" +%Y-%m-01)
MONTH_END=$(date -d "$(date +%Y-%m-01) -1 day" +%Y-%m-%d)
RUN_DIR="${JOB_DIR}/runs/${MONTH_START:0:7}"
ALERT_TO="jane@acme.example"
CURRENT_STEP="starting"

alert_and_exit() {
  local exit_code=$?
  trap - ERR
  echo "FAILED at: ${CURRENT_STEP}" >&2
  rm -f "${RUN_DIR}/orders.csv"   # don't leave customer details behind
  if [[ -z "${DRY_RUN_FLAG}" ]]; then
    printf 'Hi Jane,\n\nThe monthly sales report for %s did not go out. The step that failed was: %s.\n\nAsk me and I will look into it.\n' \
      "${MONTH_START:0:7}" "${CURRENT_STEP}" > "${RUN_DIR}/failure.md"
    python3 "${HOME}/helpers/email-send/email-send.py" --to "${ALERT_TO}" \
      --subject "Monthly sales report not sent" \
      --body "${RUN_DIR}/failure.md" --body-format markdown || echo "alert email failed too" >&2
  fi
  exit "${exit_code}"
}
trap alert_and_exit ERR
mkdir -p "${RUN_DIR}"

CURRENT_STEP="checking the sign-in"
[[ -n "${SHOP_USER:-}" && -n "${SHOP_PASS:-}" ]]

CURRENT_STEP="reading last month's orders"
# Your helper's read command: the whole month, written to a CSV, with its
# summary (including the completeness flag) saved as JSON.
python3 "${HOME}/helpers/shop/shop.py" orders --from "${MONTH_START}" --to "${MONTH_END}" \
  --csv "${RUN_DIR}/orders.csv" > "${RUN_DIR}/read-summary.json"

CURRENT_STEP="checking the read was complete"
python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("complete") is True else 1)' \
  "${RUN_DIR}/read-summary.json"

CURRENT_STEP="building the report"
python3 "${JOB_DIR}/build.py" "${RUN_DIR}/orders.csv" "${RUN_DIR}/sales-${MONTH_START:0:7}.csv"
rm -f "${RUN_DIR}/orders.csv"   # raw rows hold customer details

CURRENT_STEP="emailing sales@acme.example"
python3 "${HOME}/helpers/email-send/email-send.py" --to sales@acme.example \
  --subject "Sales, ${MONTH_START:0:7}" --body "${JOB_DIR}/email.md" --body-format markdown \
  --attach "${RUN_DIR}/sales-${MONTH_START:0:7}.csv" ${DRY_RUN_FLAG}
```

## Checklist

Before you create the program:

- [ ] The person has approved a version built by hand, and it's in the project folder.
- [ ] The script and its `README.md` are in the job's folder, with absolute paths.
- [ ] Secrets come from the environment; none are written into the script or the prompt.
- [ ] Every figure is worked out in code.
- [ ] The script checks its read was complete.
- [ ] `--dry-run` reproduces the approved version.
- [ ] A dry run without secrets stops with a clear `FAILED at:` line.
- [ ] A real failure emails a named person, and you know who.
- [ ] Files with people's details are deleted after use.
- [ ] The person has seen the dry-run output and said yes.
- [ ] The prompt only runs the script and reports one line.

Then create the program, and note in the project folder when the first real run is due so you can check it.
