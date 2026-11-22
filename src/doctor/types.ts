/**
 * Shared types for `sycamore doctor` (M57).
 *
 * Doctor must survive the config it diagnoses, so nothing under
 * `src/doctor/` may import `src/config/index.ts` or `src/lib/log.ts`,
 * directly or through anything else. `tests/doctor-imports.test.ts`
 * enforces that.
 */

import type { SycamoreTomlConfig } from "../config/toml.js";
import type { SycamoreDirectories } from "../directories.js";

export const CHECK_STATUS = {
  ok: "ok",
  info: "info",
  warn: "warn",
  error: "error",
  skipped: "skipped",
} as const;
export type CheckStatus = (typeof CHECK_STATUS)[keyof typeof CHECK_STATUS];

/** One line of the report. */
export interface CheckResult {
  status: CheckStatus;
  message: string;
  /** What to do about it, usually a command to copy. */
  fix?: string;
}

/** A named group of checks, run in order. */
export interface CheckGroup {
  name: string;
  run: (ctx: DoctorContext) => Promise<CheckResult[]> | CheckResult[];
}

/** The TOML as doctor sees it: each stage may have failed independently. */
export interface TomlState {
  path: string;
  exists: boolean;
  /** Permission bits (`stat.mode & 0o777`), when the file exists. */
  mode?: number;
  text?: string;
  /** The raw parse (smol-toml), with no Sycamore validation. */
  raw?: Record<string, unknown>;
  rawError?: string;
  /** Sycamore's own parse and validation (`parseTomlConfig`). */
  parsed?: SycamoreTomlConfig;
  parseError?: string;
}

export interface DoctorOptions {
  /** Show every unset setting, not only those from recent versions. */
  all: boolean;
  /** Show unset settings added after this version (overrides the default window). */
  since?: string;
  /** Run checks that cost money or time (a real call per provider). */
  live: boolean;
}

export interface DoctorContext {
  options: DoctorOptions;
  /** The running Sycamore's version. */
  version: string;
  home: string;
  toml: TomlState;
  /** Directories, from `[directories]` when the config parsed, else the defaults. */
  dirs: SycamoreDirectories;
  /** Whether `dirs` honours the operator's `[directories]` (false when the config didn't load). */
  dirsFromConfig: boolean;
}
