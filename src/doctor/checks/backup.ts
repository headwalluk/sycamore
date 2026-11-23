/**
 * Backups (M52): whether one has run lately, and whether anything schedules
 * them. `[backup] dir` turns backups on, but nothing runs them until the
 * housekeeping timer takes the `backup` target or the operator adds a cron
 * job, and a new install has neither. This is where that shows up.
 *
 * Doctor can't tell what's in a crontab, so it judges by the last mirror's
 * age: a full backup always mirrors first, so a fresh mirror means backups
 * are running, however they're scheduled.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKUP_DEFAULTS } from "../../constants.js";
import { expandPath } from "../../directories.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";
import { timerState, type TimerState } from "./upkeep.js";

const HOUSEKEEPING_TIMER = "sycamore-housekeeping.timer";
/** The default when [housekeeping] targets isn't set. */
const DEFAULT_TARGETS = ["bios"];
/** A nightly backup that's this old has missed at least one night. */
const STALE_BACKUP_HOURS = 36;
const MS_PER_HOUR = 60 * 60 * 1000;
const HOURS_PER_DAY = 24;

export interface BackupInputs {
  /** `[backup] dir`, expanded, or undefined when backups are off. */
  dir: string | undefined;
  /** When the last mirror finished, or undefined if none ever has. */
  lastMirrorAt: Date | undefined;
  housekeeping: TimerState;
  housekeepingEnabled: boolean;
  targets: readonly string[];
  now: Date;
}

function describeAge(ageMs: number): string {
  const hours = Math.floor(ageMs / MS_PER_HOUR);
  if (hours < 1) return "under an hour ago";
  if (hours < HOURS_PER_DAY * 2) return `${hours} hour(s) ago`;
  return `${Math.floor(hours / HOURS_PER_DAY)} days ago`;
}

/** What it takes for the housekeeping timer to run a backup each night. */
function housekeepingFixes(inputs: BackupInputs): string[] {
  const fixes: string[] = [];
  if (!inputs.targets.includes(BACKUP_DEFAULTS.HOUSEKEEPING_TARGET)) {
    fixes.push(`add "${BACKUP_DEFAULTS.HOUSEKEEPING_TARGET}" to [housekeeping] targets`);
  }
  if (!inputs.housekeepingEnabled) fixes.push("set [housekeeping] enabled = true");
  if (inputs.housekeeping !== "enabled") {
    fixes.push(`systemctl --user enable --now ${HOUSEKEEPING_TIMER}`);
  }
  return fixes;
}

export function backupResults(inputs: BackupInputs): CheckResult[] {
  if (inputs.dir === undefined) {
    return [
      {
        status: CHECK_STATUS.info,
        message: "backups are off: [backup] dir isn't set",
        fix: "set [backup] dir (docs/backup.md)",
      },
    ];
  }

  const fixes = housekeepingFixes(inputs);
  const isScheduledByHousekeeping = fixes.length === 0;
  const ageMs =
    inputs.lastMirrorAt === undefined
      ? undefined
      : inputs.now.getTime() - inputs.lastMirrorAt.getTime();
  const isFresh = ageMs !== undefined && ageMs < STALE_BACKUP_HOURS * MS_PER_HOUR;

  if (isFresh) {
    const source = isScheduledByHousekeeping
      ? "the housekeeping timer takes one each night"
      : "housekeeping doesn't take them, so they come from cron or by hand";
    return [
      { status: CHECK_STATUS.ok, message: `the last backup ran ${describeAge(ageMs)}; ${source}` },
    ];
  }

  const when =
    ageMs === undefined ? "no backup has run yet" : `the last backup ran ${describeAge(ageMs)}`;
  if (isScheduledByHousekeeping) {
    return [
      {
        status: CHECK_STATUS.warn,
        message: `${when}, though the housekeeping timer should take one each night`,
        fix: "journalctl --user -u sycamore-housekeeping.service, then sycamore backup full to take one now",
      },
    ];
  }
  return [
    {
      status: CHECK_STATUS.warn,
      message: `${when}: [backup] dir is set, but nothing schedules backups`,
      fix: `${fixes.join(", and ")} (or run sycamore backup full from cron)`,
    },
  ];
}

/** The last mirror's finish time, or undefined when none has finished. */
export function readLastMirrorAt(backupDir: string): Date | undefined {
  const recordPath = join(backupDir, BACKUP_DEFAULTS.LAST_MIRROR_FILENAME);
  if (!existsSync(recordPath)) return undefined;
  const record = JSON.parse(readFileSync(recordPath, "utf-8")) as { completedAt?: unknown };
  const completedAt =
    typeof record.completedAt === "string" ? new Date(record.completedAt) : undefined;
  if (completedAt === undefined || Number.isNaN(completedAt.getTime())) {
    throw new Error(`${recordPath} has no readable completedAt`);
  }
  return completedAt;
}

export const backupGroup: CheckGroup = {
  name: "Backups",
  run: (ctx: DoctorContext) => {
    const parsed = ctx.toml.parsed;
    if (!parsed)
      return [{ status: CHECK_STATUS.skipped, message: "skipped: the config didn't load" }];

    const rawDir = parsed.backup.dir;
    const dir = rawDir === undefined ? undefined : expandPath(rawDir, ctx.home);
    return backupResults({
      dir,
      lastMirrorAt: dir === undefined ? undefined : readLastMirrorAt(dir),
      housekeeping: timerState(HOUSEKEEPING_TIMER),
      housekeepingEnabled: parsed.housekeeping.enabled ?? false,
      targets: parsed.housekeeping.targets ?? DEFAULT_TARGETS,
      now: new Date(),
    });
  },
};
