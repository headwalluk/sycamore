/**
 * Editor leftovers: `file~` backups and `#file#` auto-saves in the agent's
 * own directories. Clutter, mostly, but a copy of sycamore.toml holds every
 * key the real one does, so it gets the real one's permission rule.
 *
 * The `tempfiles` housekeeping target clears them automatically; it's
 * opt-in, so this is also where an operator finds out it's off.
 */

import { FILE_PERMISSIONS, HOUSEKEEPING_DEFAULTS } from "../../constants.js";
import {
  editorLeftoverRoots,
  findEditorLeftovers,
  SECRET_BEARING_FILE,
  type EditorLeftover,
} from "../../lib/editor-leftovers.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

const TEMPFILES_TARGET = "tempfiles";
/** Name this many files in the report; count the rest. */
const MAX_LISTED = 8;
const SHELL_SAFE = /^[\w@%+=:,./~-]+$/;

function octal(mode: number): string {
  return `0${mode.toString(8).padStart(3, "0")}`;
}

function tilde(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function shellQuote(path: string): string {
  return SHELL_SAFE.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

export interface TempfileInputs {
  /** Whether housekeeping runs with the `tempfiles` target. */
  isTargetActive: boolean;
  retentionHours: number;
  /** Shown as `~` in messages; fixes keep the full path. */
  home: string;
}

export function tempfileResults(
  leftovers: readonly EditorLeftover[],
  inputs: TempfileInputs,
): CheckResult[] {
  if (leftovers.length === 0) {
    return [
      { status: CHECK_STATUS.ok, message: "no editor backup files in the agent's directories" },
    ];
  }

  const results: CheckResult[] = [];
  const allowedModes: readonly number[] = FILE_PERMISSIONS.ENV_ALLOWED_MODES;
  for (const leftover of leftovers) {
    const isConfigCopy = leftover.original === SECRET_BEARING_FILE;
    if (!isConfigCopy || allowedModes.includes(leftover.mode)) continue;
    results.push({
      status: CHECK_STATUS.error,
      message: `${tilde(leftover.path, inputs.home)} is mode ${octal(leftover.mode)}: it's a copy of your config, keys and all, and other users can read it`,
      fix: `rm ${shellQuote(leftover.path)}`,
    });
  }

  const listed = leftovers
    .slice(0, MAX_LISTED)
    .map((leftover) => tilde(leftover.path, inputs.home));
  const unlisted = leftovers.length - listed.length;
  const names = listed.join(", ") + (unlisted > 0 ? `, and ${unlisted} more` : "");
  if (inputs.isTargetActive) {
    results.push({
      status: CHECK_STATUS.info,
      message: `${leftovers.length} editor backup file(s), which housekeeping clears once they're ${inputs.retentionHours} hours old: ${names}`,
    });
    return results;
  }

  const removal =
    unlisted > 0
      ? "remove them by hand"
      : `rm ${leftovers.map((leftover) => shellQuote(leftover.path)).join(" ")}`;
  results.push({
    status: CHECK_STATUS.warn,
    message: `${leftovers.length} editor backup file(s), and housekeeping's ${TEMPFILES_TARGET} target is off, so they build up: ${names}`,
    fix: `${removal}; add "${TEMPFILES_TARGET}" to [housekeeping] targets to clear them every night`,
  });
  return results;
}

export const tempfilesGroup: CheckGroup = {
  name: "Editor leftovers",
  run: (ctx: DoctorContext) => {
    const leftovers = findEditorLeftovers(editorLeftoverRoots(ctx.dirs), [ctx.dirs.data]);
    const housekeeping = ctx.toml.parsed?.housekeeping;
    const targets = housekeeping?.targets ?? HOUSEKEEPING_DEFAULTS.TARGETS;
    const isEnabled = housekeeping?.enabled ?? HOUSEKEEPING_DEFAULTS.ENABLED;
    return tempfileResults(leftovers, {
      isTargetActive: isEnabled && targets.includes(TEMPFILES_TARGET),
      retentionHours:
        housekeeping?.tempfiles_retention_hours ?? HOUSEKEEPING_DEFAULTS.TEMPFILES_RETENTION_HOURS,
      home: ctx.home,
    });
  },
};
