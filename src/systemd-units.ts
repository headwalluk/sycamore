/**
 * The systemd user units `sycamore init` installs.
 *
 * The files in `systemd/` are written for the common install: an npm user
 * prefix, with the commands in `~/.local/bin`. Copying them as they are
 * breaks any other install. A system-wide install (`npm install -g` as root,
 * as the Podman image does) has its commands in `/usr/local/bin`, and an nvm
 * install keeps `node` somewhere the unit's `PATH` doesn't list, so the
 * commands' `#!/usr/bin/env node` line can't find it.
 *
 * So init renders each unit for the install it's running from. Two kinds of
 * line change:
 *
 *   - `ExecStart=%h/.local/bin/<command> …` points at the directory the
 *     running `sycamore` command lives in.
 *   - `Environment=PATH=…` keeps the shipped directories and adds that
 *     directory and the running `node`'s directory when they're missing.
 *
 * Everything else, timers included, is written as shipped.
 *
 * Paths are written in unit syntax: a literal `%` doubled (it would be a
 * specifier), and a value with whitespace, a quote or a backslash
 * double-quoted with C escapes, which is how systemd unquotes it. Typical
 * paths need none of this, so they render exactly as before. Checked with
 * `systemd-analyze verify`: spaces, `%`, `$`, `;`, `&`, `#`, `*`, brackets
 * and non-ASCII letters all work in the program path, but systemd refuses
 * to run a program whose path holds a quote, a backslash or a control
 * character, however it's quoted, so init refuses those bin directories
 * rather than write a unit that can't start. A PATH entry can't hold `:`.
 *
 * An installed unit is never overwritten silently. When it differs from what
 * init would write, init reports it, and `sycamore init --rewrite-units`
 * replaces it after keeping a dated copy. Operator customisation belongs in
 * drop-ins (`systemctl --user edit sycamore`), which survive a rewrite.
 *
 * Like `provision.ts`, this depends on nothing but `node:fs` / `node:path`,
 * because init runs before any config exists.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Every unit init installs, in install order. */
export const SYSTEMD_UNIT_FILES = [
  "sycamore.service",
  "sycamore-dream.service",
  "sycamore-dream.timer",
  "sycamore-housekeeping.service",
  "sycamore-housekeeping.timer",
] as const;

/** The bin directory the shipped units are written for. */
export const SHIPPED_BIN_DIR = "%h/.local/bin";

/** systemd's specifier for the user's home directory. */
const HOME_SPECIFIER = "%h";
const EXEC_START_PREFIX = `ExecStart=${SHIPPED_BIN_DIR}/`;
const PATH_LINE_PREFIX = "Environment=PATH=";
const PATH_SEPARATOR = ":";

/** A value systemd would split or unescape unless it's double-quoted. */
const NEEDS_QUOTING = /[\s"'\\]/;
/** Characters no unit line can carry. */
const LINE_BREAK = /[\r\n\0]/;
/** Characters systemd refuses in an executable's path ("contains special characters"). */
const EXEC_PATH_REFUSED = /["'\\\p{Cc}]/u;

/** The commands a bin directory must hold to count as Sycamore's. */
const SYCAMORE_COMMANDS = ["sycamore", "sycamore-daemon"] as const;

/** Where the running install lives, which the units are rendered for. */
export interface UnitEnvironment {
  /** The user's home directory. Paths under it are written with `%h`. */
  home: string;
  /** The directory holding `sycamore` and `sycamore-daemon`. */
  binDir: string;
  /** The directory holding the `node` running init. */
  nodeDir: string;
}

/**
 * The directory the units should run Sycamore's commands from.
 *
 * `invokedPath` is `process.argv[1]`, which keeps the path the command was
 * run as, so a global install run as `/usr/local/bin/sycamore` gives
 * `/usr/local/bin`. When that directory doesn't hold both commands (a run
 * through `tsx`, say), fall back to the package's own `bin/`, which every
 * install has.
 */
export function resolveBinDir(invokedPath: string | undefined, packageRoot: string): string {
  const packageBinDir = join(packageRoot, "bin");
  if (!invokedPath) return packageBinDir;

  const invokedDir = dirname(invokedPath);
  const hasBothCommands = SYCAMORE_COMMANDS.every((command) =>
    existsSync(join(invokedDir, command)),
  );
  return hasBothCommands ? invokedDir : packageBinDir;
}

/** A literal piece of a unit value: `%` doubled, so it isn't read as a specifier. */
function escapeSpecifiers(text: string): string {
  return text.replaceAll("%", "%%");
}

/** Double-quote a unit value, escaping what systemd's C unescaping would consume. */
function quoteUnitValue(value: string): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${escaped}"`;
}

/** Quote a unit value only when it needs it, so ordinary paths render unchanged. */
function unitValue(value: string): string {
  return NEEDS_QUOTING.test(value) ? quoteUnitValue(value) : value;
}

function assertWritable(path: string, what: string): void {
  if (LINE_BREAK.test(path)) {
    throw new Error(
      `can't write a systemd unit for ${what} ${JSON.stringify(path)}: it contains a line break`,
    );
  }
}

/**
 * Write a path the way a unit should: `%h/…` when it's under the home
 * directory, with any literal `%` doubled. Quoting is left to the caller,
 * which knows whether the path stands alone or inside a larger value.
 */
export function toUnitPath(path: string, home: string): string {
  assertWritable(path, "the path");
  if (path === home) return HOME_SPECIFIER;
  const homePrefix = `${home}/`;
  if (path.startsWith(homePrefix)) {
    return `${HOME_SPECIFIER}/${escapeSpecifiers(path.slice(homePrefix.length))}`;
  }
  return escapeSpecifiers(path);
}

/** The shipped `PATH`, plus the bin and node directories if it leaves them out. */
export function renderPathValue(shippedPath: string, env: UnitEnvironment): string {
  for (const [dir, what] of [
    [env.binDir, "the bin directory"],
    [env.nodeDir, "node's directory"],
  ] as const) {
    if (dir.includes(PATH_SEPARATOR)) {
      throw new Error(
        `can't put ${what} ${JSON.stringify(dir)} on a unit's PATH: it contains "${PATH_SEPARATOR}"`,
      );
    }
  }
  const entries = shippedPath.split(PATH_SEPARATOR).filter((entry) => entry.length > 0);
  const required = [toUnitPath(env.binDir, env.home), toUnitPath(env.nodeDir, env.home)];
  for (const entry of required) {
    if (!entries.includes(entry)) entries.push(entry);
  }
  return entries.join(PATH_SEPARATOR);
}

/** Render one shipped unit for the running install. */
export function renderUnit(template: string, env: UnitEnvironment): string {
  if (EXEC_PATH_REFUSED.test(env.binDir)) {
    throw new Error(
      `systemd won't run a program from ${JSON.stringify(env.binDir)}: its path holds a quote, ` +
        "a backslash or a control character. Install Sycamore somewhere without them.",
    );
  }
  const unitBinDir = toUnitPath(env.binDir, env.home);
  const lines = template.split("\n").map((line) => {
    if (line.startsWith(EXEC_START_PREFIX)) {
      // The shipped line is `<command>[ <args>]`; only the program path is ours.
      const command = line.slice(EXEC_START_PREFIX.length);
      const argsStart = command.indexOf(" ");
      const program = argsStart === -1 ? command : command.slice(0, argsStart);
      const args = argsStart === -1 ? "" : command.slice(argsStart);
      const programPath = `${unitBinDir}/${program}`;
      return `ExecStart=${unitValue(programPath)}${args}`;
    }
    if (line.startsWith(PATH_LINE_PREFIX)) {
      const shippedPath = line.slice(PATH_LINE_PREFIX.length);
      const assignment = `PATH=${renderPathValue(shippedPath, env)}`;
      return `Environment=${unitValue(assignment)}`;
    }
    return line;
  });
  return lines.join("\n");
}

export const UNIT_STATUS = {
  /** Not installed before; written now. */
  written: "written",
  /** Installed and identical to what init would write. */
  current: "current",
  /** Installed but different; left alone (no `--rewrite-units`). */
  differs: "differs",
  /** Installed but different; replaced, with the old file kept. */
  rewritten: "rewritten",
  /** The shipped template is missing, so there's nothing to install. */
  noTemplate: "no-template",
} as const;
export type UnitStatus = (typeof UNIT_STATUS)[keyof typeof UNIT_STATUS];

export interface UnitOutcome {
  unit: string;
  /** Where the unit is (or would be) installed. */
  path: string;
  status: UnitStatus;
  /** The dated copy of the old unit, when it was rewritten. */
  backupPath?: string;
}

export interface InstallUnitsOptions {
  /** The shipped `systemd/` directory. */
  sourceDir: string;
  /** Usually `~/.config/systemd/user`. */
  targetDir: string;
  env: UnitEnvironment;
  /** Replace installed units that differ, keeping a dated copy of each. */
  rewrite: boolean;
  /** Stamp for backup names. Tests pass a fixed one. */
  now?: Date;
}

/** `20261117-213005`, local time: sorts in order, safe in a file name. */
function backupStamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}-${time}`;
}

/** Install, check or rewrite every unit. Returns one outcome per unit. */
export function installUnits(opts: InstallUnitsOptions): UnitOutcome[] {
  const outcomes: UnitOutcome[] = [];
  const now = opts.now ?? new Date();

  for (const unit of SYSTEMD_UNIT_FILES) {
    const sourcePath = join(opts.sourceDir, unit);
    const targetPath = join(opts.targetDir, unit);

    if (!existsSync(sourcePath)) {
      outcomes.push({ unit, path: targetPath, status: UNIT_STATUS.noTemplate });
      continue;
    }
    const rendered = renderUnit(readFileSync(sourcePath, "utf-8"), opts.env);

    if (!existsSync(targetPath)) {
      mkdirSync(opts.targetDir, { recursive: true });
      writeFileSync(targetPath, rendered);
      outcomes.push({ unit, path: targetPath, status: UNIT_STATUS.written });
      continue;
    }

    const installed = readFileSync(targetPath, "utf-8");
    if (installed === rendered) {
      outcomes.push({ unit, path: targetPath, status: UNIT_STATUS.current });
      continue;
    }
    if (!opts.rewrite) {
      outcomes.push({ unit, path: targetPath, status: UNIT_STATUS.differs });
      continue;
    }

    const backupPath = `${targetPath}.${backupStamp(now)}.bak`;
    copyFileSync(targetPath, backupPath);
    writeFileSync(targetPath, rendered);
    outcomes.push({ unit, path: targetPath, status: UNIT_STATUS.rewritten, backupPath });
  }

  return outcomes;
}
