/**
 * Config checks: the file, its permissions, whether it parses, and whether
 * the daemon would start with it. The settings themselves (unknown, retired,
 * new) are in `settings.ts`.
 */

import { FILE_PERMISSIONS } from "../../constants.js";
import { checkDaemonWouldStart } from "../startup-check.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

function octal(mode: number): string {
  return `0${mode.toString(8).padStart(3, "0")}`;
}

export function configFileResults(ctx: DoctorContext): CheckResult[] {
  const { toml } = ctx;
  const results: CheckResult[] = [];

  if (!toml.exists) {
    return [
      {
        status: CHECK_STATUS.error,
        message: `${toml.path} doesn't exist`,
        fix: "sycamore init",
      },
    ];
  }

  const allowedModes: readonly number[] = FILE_PERMISSIONS.ENV_ALLOWED_MODES;
  if (toml.mode !== undefined && allowedModes.includes(toml.mode)) {
    results.push({ status: CHECK_STATUS.ok, message: `${toml.path} is mode ${octal(toml.mode)}` });
  } else if (toml.mode !== undefined) {
    results.push({
      status: CHECK_STATUS.error,
      message: `${toml.path} is mode ${octal(toml.mode)}: it holds keys, and the daemon won't start until only you can read it`,
      fix: `chmod ${octal(FILE_PERMISSIONS.ENV_RECOMMENDED_MODE)} ${toml.path}`,
    });
  }

  if (toml.rawError) {
    results.push({
      status: CHECK_STATUS.error,
      message: `it isn't valid TOML: ${toml.rawError}`,
      fix: `fix the line it names in ${toml.path}`,
    });
    return results;
  }
  if (toml.parseError) {
    results.push({
      status: CHECK_STATUS.error,
      message: `Sycamore rejects it: ${toml.parseError}`,
      fix: `fix the setting it names in ${toml.path}`,
    });
    return results;
  }
  results.push({
    status: CHECK_STATUS.ok,
    message: "it parses, and every setting Sycamore checks is valid",
  });
  return results;
}

export function startupResults(): CheckResult[] {
  const outcome = checkDaemonWouldStart();
  if (outcome.ok) {
    return [{ status: CHECK_STATUS.ok, message: "the daemon would start with it" }];
  }
  return [
    {
      status: CHECK_STATUS.error,
      message: outcome.timedOut
        ? `couldn't confirm the daemon would start: ${outcome.error}`
        : `the daemon wouldn't start: ${outcome.error}`,
    },
  ];
}

export const configGroup: CheckGroup = {
  name: "Config",
  run: (ctx) => {
    const results = configFileResults(ctx);
    // A missing or unreadable file already says why the daemon won't start.
    const isWorthStarting = ctx.toml.exists && ctx.toml.rawError === undefined;
    if (isWorthStarting) results.push(...startupResults());
    return results;
  },
};
