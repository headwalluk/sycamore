/**
 * Memory upkeep checks: the dream and housekeeping timers, housekeeping's
 * targets, a stale dream lock, change events (M56) waiting or failed, and
 * whether anything reads the inner monologue's notes (M50).
 *
 * Memory upkeep is off by default: the dream can
 * run every night while nothing files what it writes. This is where that
 * shows up.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { DAYDREAM_DEFAULTS, MONOLOGUE_DEFAULTS } from "../../constants.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

const DREAM_TIMER = "sycamore-dream.timer";
const HOUSEKEEPING_TIMER = "sycamore-housekeeping.timer";
/** Housekeeping targets that file what the dream writes. */
const UPKEEP_TARGETS = ["core", "long_term"] as const;
/** The default when [housekeeping] targets isn't set. */
const DEFAULT_TARGETS = ["bios"];
const DREAM_LOCK_FILE = "dream.lock";
/** A dream or housekeeping run that's held the lock this long has almost certainly died. */
const STALE_LOCK_HOURS = 6;
const MS_PER_HOUR = 60 * 60 * 1000;
const DEFAULT_DB_FILE = "sycamore.sqlite";
const SQLITE_CLIENT = "better-sqlite3";
const MONOLOGUE_MODE = "monologue";
const DAYDREAM_SCHEDULE = "daydream";
const ACTIVE_STATUS = "active";
/** The bundled reflect prompt, three levels up from src/doctor/checks/ or dist/doctor/checks/. */
const REFLECT_PROMPT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../templates/daydreams/daydream-reflect.md",
);

/** The command that sets up a reflections program from the bundled prompt. */
export function reflectionsFix(promptPath: string = REFLECT_PROMPT_PATH): string {
  return (
    "sycamore program create --name reflections --daydream --conversation-mode monologue " +
    `--prompt-file ${promptPath}`
  );
}

export type TimerState = "enabled" | "disabled" | "unknown";

/** `systemctl --user is-enabled`, or "unknown" when there's no systemd user instance to ask. */
export function timerState(unit: string): TimerState {
  try {
    const output = execFileSync("systemctl", ["--user", "is-enabled", unit], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return output === "enabled" ? "enabled" : "disabled";
  } catch (err) {
    // is-enabled exits non-zero for a disabled or missing unit and prints why;
    // anything else (no systemctl, no user bus) means we can't tell.
    const stdout = (err as { stdout?: string }).stdout?.trim() ?? "";
    const isAnswer = ["disabled", "masked", "static", "not-found", "linked"].some((word) =>
      stdout.startsWith(word),
    );
    return isAnswer ? "disabled" : "unknown";
  }
}

export interface UpkeepInputs {
  dream: TimerState;
  housekeeping: TimerState;
  housekeepingEnabled: boolean;
  targets: readonly string[];
}

export function upkeepResults(inputs: UpkeepInputs): CheckResult[] {
  if (inputs.dream === "unknown") {
    return [
      {
        status: CHECK_STATUS.skipped,
        message:
          "timers skipped: there's no systemd user instance to ask (a dev checkout or a container?)",
      },
    ];
  }
  if (inputs.dream === "disabled") {
    return [
      {
        status: CHECK_STATUS.warn,
        message: `${DREAM_TIMER} isn't enabled, so conversations never reach long-term memory`,
        fix: `systemctl --user enable --now ${DREAM_TIMER}`,
      },
    ];
  }

  const results: CheckResult[] = [
    { status: CHECK_STATUS.ok, message: `${DREAM_TIMER} is enabled` },
  ];
  const missingTargets = UPKEEP_TARGETS.filter((target) => !inputs.targets.includes(target));
  const isUpkeepRunning = inputs.housekeeping === "enabled" && inputs.housekeepingEnabled;
  if (!isUpkeepRunning) {
    const fixes: string[] = [];
    if (inputs.housekeeping !== "enabled")
      fixes.push(`systemctl --user enable --now ${HOUSEKEEPING_TIMER}`);
    if (!inputs.housekeepingEnabled) fixes.push("set [housekeeping] enabled = true");
    results.push({
      status: CHECK_STATUS.error,
      message:
        "the dream runs but housekeeping doesn't, so core memory's ## Unfiled and the long-term dailies grow for ever",
      fix: fixes.join(", and "),
    });
  }
  if (missingTargets.length > 0) {
    results.push({
      status: isUpkeepRunning ? CHECK_STATUS.error : CHECK_STATUS.warn,
      message: `[housekeeping] targets leaves out ${missingTargets.join(" and ")}, which file what the dream writes`,
      fix: `add ${missingTargets.map((target) => `"${target}"`).join(" and ")} to [housekeeping] targets`,
    });
  }
  if (isUpkeepRunning && missingTargets.length === 0) {
    results.push({
      status: CHECK_STATUS.ok,
      message: "housekeeping runs, and files what the dream writes",
    });
  }
  return results;
}

/** A dream lock older than STALE_LOCK_HOURS whose holder (when it says) is gone. */
export function staleLockResults(lockPath: string, now: number = Date.now()): CheckResult[] {
  if (!existsSync(lockPath)) return [];
  const ageHours = (now - statSync(lockPath).mtimeMs) / MS_PER_HOUR;
  if (ageHours < STALE_LOCK_HOURS) return [];

  // Housekeeping writes {holder, pid}; the dream's lock is empty.
  let holderPid: number | undefined;
  const text = readFileSync(lockPath, "utf-8").trim();
  if (text.startsWith("{")) {
    const parsed = JSON.parse(text) as { pid?: unknown };
    if (typeof parsed.pid === "number") holderPid = parsed.pid;
  }
  if (holderPid !== undefined && isProcessAlive(holderPid)) return [];

  return [
    {
      status: CHECK_STATUS.warn,
      message: `${lockPath} is ${Math.round(ageHours)} hours old: a dream or housekeeping run died holding it, and every dream since has refused to start`,
      fix: `make sure no dream, housekeeping or backup is running, then rm ${lockPath}`,
    },
  ];
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Change events (M56) that failed, or are waiting for the next dream. */
export function changeEventResults(dbPath: string): CheckResult[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_changes'")
      .get();
    if (!hasTable) return [];
    const failed = db
      .prepare("SELECT summary, result FROM memory_changes WHERE status = 'failed'")
      .all() as { summary: string; result: string | null }[];
    const pending = db
      .prepare("SELECT COUNT(*) AS n FROM memory_changes WHERE status = 'pending'")
      .get() as {
      n: number;
    };
    const results: CheckResult[] = failed.map((row) => ({
      status: CHECK_STATUS.warn,
      message: `the change "${row.summary}" failed three times and was given up: ${
        (JSON.parse(row.result ?? "{}") as { reason?: string }).reason ?? "no reason recorded"
      }`,
      fix: "sycamore memory changes; fix the memory by hand, or tell the agent again in a conversation",
    }));
    if (pending.n > 0) {
      results.push({
        status: CHECK_STATUS.info,
        message: `${pending.n} change event(s) waiting for the next dream (sycamore memory changes)`,
      });
    }
    return results;
  } finally {
    db.close();
  }
}

export interface MonologueInputs {
  isMonologueOn: boolean;
  isDaydreamOn: boolean;
}

/**
 * The inner monologue's notes are only read by a monologue program. With the
 * monologue on and no active one, `note_to_self` notes pile up unread until
 * the pending cap refuses new ones.
 */
export function monologueProgramResults(dbPath: string, inputs: MonologueInputs): CheckResult[] {
  if (!inputs.isMonologueOn) return [];

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'programs'")
      .get();
    if (!hasTable) return [];
    const programs = db
      .prepare(
        "SELECT name, schedule_kind FROM programs WHERE conversation_mode = ? AND status = ?",
      )
      .all(MONOLOGUE_MODE, ACTIVE_STATUS) as { name: string; schedule_kind: string }[];

    if (programs.length === 0) {
      return [
        {
          status: CHECK_STATUS.warn,
          message:
            "the inner monologue is on, but no monologue program is active, so note_to_self notes are never read",
          fix: reflectionsFix(),
        },
      ];
    }

    const runnable = programs.filter(
      (program) => inputs.isDaydreamOn || program.schedule_kind !== DAYDREAM_SCHEDULE,
    );
    if (runnable.length === 0) {
      const names = programs.map((program) => program.name).join(", ");
      return [
        {
          status: CHECK_STATUS.warn,
          message: `the monologue program(s) ${names} run on the daydream schedule, but [daydream] is off, so they never run`,
          fix: "set [daydream] enabled = true, or move the program onto a clock",
        },
      ];
    }
    return [
      {
        status: CHECK_STATUS.ok,
        message: `${runnable.length} monologue program(s) read the agent's notes`,
      },
    ];
  } finally {
    db.close();
  }
}

export const upkeepGroup: CheckGroup = {
  name: "Memory upkeep",
  run: (ctx: DoctorContext) => {
    const parsed = ctx.toml.parsed;
    if (!parsed)
      return [{ status: CHECK_STATUS.skipped, message: "skipped: the config didn't load" }];

    const results = upkeepResults({
      dream: timerState(DREAM_TIMER),
      housekeeping: timerState(HOUSEKEEPING_TIMER),
      housekeepingEnabled: parsed.housekeeping.enabled ?? false,
      targets: parsed.housekeeping.targets ?? DEFAULT_TARGETS,
    });
    results.push(...staleLockResults(`${ctx.dirs.data}/${DREAM_LOCK_FILE}`));

    const isSqlite = (parsed.database.client ?? SQLITE_CLIENT) === SQLITE_CLIENT;
    const configured = parsed.database.file?.trim();
    const dbPath = configured
      ? configured.replace(/^~(?=\/)/, ctx.home)
      : `${ctx.dirs.data}/${DEFAULT_DB_FILE}`;
    if (isSqlite && existsSync(dbPath)) {
      results.push(...changeEventResults(dbPath));
      results.push(
        ...monologueProgramResults(dbPath, {
          isMonologueOn: parsed.monologue.enabled ?? MONOLOGUE_DEFAULTS.ENABLED,
          isDaydreamOn: parsed.daydream.enabled ?? DAYDREAM_DEFAULTS.ENABLED,
        }),
      );
    }
    return results;
  },
};
