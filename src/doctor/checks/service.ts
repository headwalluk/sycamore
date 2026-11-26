/**
 * Service checks: whether the systemd user services can actually run.
 *
 * Asks systemd for each service's effective `ExecStart` and `PATH`, which
 * include any drop-ins, rather than reading the unit files. Three things go
 * wrong in practice:
 *
 *   - `ExecStart` points at a command that isn't there (a unit written for a
 *     user-prefix install, on a system-wide one).
 *   - `PATH` can't find `node`, so the commands' `#!/usr/bin/env node` line
 *     fails (nvm installs).
 *   - `~/.local/bin` exists but isn't on `PATH`, so helpers installed there
 *     work in a terminal and not for the agent (units from before v0.63.0).
 *
 * `sycamore init --rewrite-units` fixes all three (see src/systemd-units.ts).
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

/** The services whose environment matters. Timers only start these. */
const SERVICES = ["sycamore.service", "sycamore-dream.service", "sycamore-housekeeping.service"];
const LOCAL_BIN = ".local/bin";
const NODE_COMMAND = "node";
const NOT_FOUND = "not-found";
const UNIT_FIX = "sycamore init --rewrite-units, then systemctl --user daemon-reload";

/** What systemd says about one service. */
export interface ServiceFacts {
  unit: string;
  /** `LoadState`: "loaded", "not-found", … */
  loadState: string;
  /** The program `ExecStart` runs, when there is one. */
  execStartPath?: string;
  /** The `PATH` from `Environment=`, when the unit sets one. */
  pathValue?: string;
}

/** Ask systemd about a service, or null when there's no systemd user instance to ask. */
export function readServiceFacts(unit: string): ServiceFacts | null {
  let output: string;
  try {
    output = execFileSync(
      "systemctl",
      ["--user", "show", unit, "--property=LoadState,ExecStart,Environment"],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    );
    // eslint-disable-next-line house/no-swallowed-catch -- no systemctl or no user bus; doctor reports the unit as unknown
  } catch {
    // No systemctl, or no user bus (a container without systemd, a CI box).
    return null;
  }
  return parseServiceShow(unit, output);
}

/**
 * Parse `systemctl show` output. `ExecStart` looks like
 * `{ path=/usr/local/bin/sycamore-daemon ; argv[]=… }` and `Environment`
 * is space-separated `KEY=value` pairs.
 */
export function parseServiceShow(unit: string, output: string): ServiceFacts {
  const facts: ServiceFacts = { unit, loadState: "" };
  for (const line of output.split("\n")) {
    if (line.startsWith("LoadState=")) {
      facts.loadState = line.slice("LoadState=".length).trim();
    } else if (line.startsWith("ExecStart=")) {
      const match = /path=(\S+)/.exec(line);
      if (match?.[1]) facts.execStartPath = match[1];
    } else if (line.startsWith("Environment=")) {
      const pathEntry = line
        .slice("Environment=".length)
        .split(" ")
        .find((pair) => pair.startsWith("PATH="));
      if (pathEntry) facts.pathValue = pathEntry.slice("PATH=".length);
    }
  }
  return facts;
}

export interface ServiceInputs {
  home: string;
  /** Each service's facts, or null when systemd couldn't be asked. */
  services: (ServiceFacts | null)[];
  /** Whether a path exists. Tests pass a fake. */
  exists?: (path: string) => boolean;
}

export function serviceResults(inputs: ServiceInputs): CheckResult[] {
  const exists = inputs.exists ?? existsSync;
  const hasSystemd = inputs.services.every((facts) => facts !== null);
  if (!hasSystemd) {
    return [
      {
        status: CHECK_STATUS.skipped,
        message: "services skipped: there's no systemd user instance to ask",
      },
    ];
  }

  const installed = inputs.services.filter(
    (facts): facts is ServiceFacts => facts !== null && facts.loadState !== NOT_FOUND,
  );
  if (installed.length === 0) {
    return [
      {
        status: CHECK_STATUS.skipped,
        message: "services skipped: sycamore.service isn't installed (a dev checkout?)",
        fix: "sycamore init",
      },
    ];
  }

  const localBin = join(inputs.home, LOCAL_BIN);
  const hasLocalBin = exists(localBin);
  const results: CheckResult[] = [];

  for (const facts of installed) {
    const pathEntries = (facts.pathValue ?? "").split(":").filter((entry) => entry.length > 0);
    const command = facts.execStartPath;

    if (!command || !exists(command)) {
      results.push({
        status: CHECK_STATUS.error,
        message: `${facts.unit} runs ${command ?? "nothing"}, which doesn't exist`,
        fix: UNIT_FIX,
      });
      continue;
    }

    const canFindNode = pathEntries.some((entry) => exists(join(entry, NODE_COMMAND)));
    if (!canFindNode) {
      results.push({
        status: CHECK_STATUS.error,
        message: `${facts.unit}'s PATH can't find node, so ${command} can't start`,
        fix: UNIT_FIX,
      });
    }

    const isLocalBinMissing = hasLocalBin && !pathEntries.includes(localBin);
    if (isLocalBinMissing) {
      results.push({
        status: CHECK_STATUS.warn,
        message: `${facts.unit}'s PATH leaves out ~/${LOCAL_BIN}, so the agent can't run commands installed there`,
        fix: UNIT_FIX,
      });
    }

    const commandDir = dirname(command);
    if (!pathEntries.includes(commandDir)) {
      results.push({
        status: CHECK_STATUS.warn,
        message: `${facts.unit}'s PATH leaves out ${commandDir}, so the agent can't run sycamore itself`,
        fix: UNIT_FIX,
      });
    }
  }

  if (results.length === 0) {
    const daemon = installed.find((facts) => facts.unit === SERVICES[0]);
    results.push({
      status: CHECK_STATUS.ok,
      message: `services run ${daemon?.execStartPath ?? installed[0]?.execStartPath}, and their PATH finds node`,
    });
  }
  return results;
}

export const serviceGroup: CheckGroup = {
  name: "Service",
  run: (ctx: DoctorContext): CheckResult[] =>
    serviceResults({ home: ctx.home, services: SERVICES.map(readServiceFacts) }),
};
