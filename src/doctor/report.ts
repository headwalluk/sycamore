/**
 * Run doctor's check groups and render the results.
 *
 * A check that throws becomes an error line naming the group: doctor
 * itself never stops part-way because one check went wrong.
 */

import { bold, dim, green, red, yellow } from "../cli/color.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "./types.js";

/** Exit statuses: nothing wrong, something wrong, or doctor couldn't run. */
export const DOCTOR_EXIT = {
  ok: 0,
  problems: 1,
  failed: 2,
} as const;

export interface GroupReport {
  name: string;
  results: CheckResult[];
}

export interface DoctorReport {
  version: string;
  groups: GroupReport[];
  errors: number;
  warnings: number;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runChecks(
  ctx: DoctorContext,
  groups: readonly CheckGroup[],
): Promise<DoctorReport> {
  const report: DoctorReport = { version: ctx.version, groups: [], errors: 0, warnings: 0 };
  for (const group of groups) {
    let results: CheckResult[];
    try {
      results = await group.run(ctx);
    } catch (err) {
      results = [
        {
          status: CHECK_STATUS.error,
          message: `this check failed to run: ${errorMessage(err)}`,
          fix: "a bug in doctor; please report it with the message above",
        },
      ];
    }
    for (const result of results) {
      if (result.status === CHECK_STATUS.error) report.errors += 1;
      if (result.status === CHECK_STATUS.warn) report.warnings += 1;
    }
    report.groups.push({ name: group.name, results });
  }
  return report;
}

const STATUS_MARK: Record<CheckResult["status"], string> = {
  ok: green("✓"),
  info: dim("·"),
  warn: yellow("!"),
  error: red("✗"),
  skipped: dim("-"),
};

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function renderText(report: DoctorReport): string {
  const lines: string[] = [`Sycamore ${report.version}`];
  for (const group of report.groups) {
    lines.push("", bold(group.name));
    for (const result of group.results) {
      lines.push(`  ${STATUS_MARK[result.status]} ${result.message}`);
      if (result.fix) lines.push(dim(`      fix: ${result.fix}`));
    }
  }
  lines.push("");
  const isClean = report.errors === 0 && report.warnings === 0;
  if (isClean) {
    lines.push(green("No problems found."));
  } else {
    lines.push(`${plural(report.errors, "error")}, ${plural(report.warnings, "warning")}.`);
  }
  return lines.join("\n");
}

export function renderJson(report: DoctorReport): string {
  return JSON.stringify(report, null, 2);
}

export function exitStatusFor(report: DoctorReport): number {
  return report.errors > 0 ? DOCTOR_EXIT.problems : DOCTOR_EXIT.ok;
}
