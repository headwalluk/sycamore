/**
 * Shared program state-transition helpers (M46.1).
 *
 * Extracted so the chat-side management tools (`program_pause`/`resume`/
 * `cancel`) and the admin CLI (`sycamore program pause|resume|cancel`) compute
 * terminality and the post-resume `next_run_at` the same way. The two surfaces
 * differ only in how they report the outcome (a ToolResult vs. console output),
 * never in what the transition means.
 */

import { TERMINAL_PROGRAM_STATUSES, type ProgramRow } from "./types.js";
import { parseProgramRow } from "./queries.js";
import { computeNextFireTime } from "./cron-expression.js";

/** A program in a terminal status will not run again without operator action. */
export function isTerminalStatus(status: string): boolean {
  return (TERMINAL_PROGRAM_STATUSES as readonly string[]).includes(status);
}

/**
 * Recompute `next_run_at` from now for a resumed program — no back-fill of runs
 * missed while paused. cron → the next wall-clock fire; interval → run now;
 * once → its fixed instant; daydream → none (the daydream timer picks it). A cron expression that no longer parses yields
 * `null` (the program is effectively dormant until edited), matching the
 * conservative behaviour of the chat tool.
 */
export function recomputeNextRun(row: ProgramRow): string | null {
  const schedule = parseProgramRow(row).schedule;
  switch (schedule.kind) {
    case "cron":
      try {
        return computeNextFireTime(schedule.cronExpression, schedule.timezone).nextFireAt;
        // eslint-disable-next-line house/no-swallowed-catch -- an unparseable cron leaves the program dormant, by contract
      } catch {
        return null;
      }
    case "interval":
      return new Date().toISOString();
    case "once":
      return schedule.runAt;
    case "daydream":
      return null;
  }
}
