/**
 * Build what every doctor check reads: the TOML in each stage of loading,
 * and the directories. Nothing here throws for a bad config: each stage
 * records its own failure and the checks decide what that means.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { parse as parseToml } from "smol-toml";
import { parseTomlConfig } from "../config/toml.js";
import { PROJECT } from "../constants.js";
import { applyLegacyProjectsAlias, resolveDirectories } from "../directories.js";
import type { DoctorContext, DoctorOptions, TomlState } from "./types.js";

const TOML_FILE_NAME = "sycamore.toml";
const PERMISSION_BITS = 0o777;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Read the TOML at `path` as far as it will go. */
export function readTomlState(path: string): TomlState {
  const state: TomlState = { path, exists: existsSync(path) };
  if (!state.exists) return state;

  try {
    state.mode = statSync(path).mode & PERMISSION_BITS;
    state.text = readFileSync(path, "utf-8");
  } catch (err) {
    state.rawError = `can't read it: ${errorMessage(err)}`;
    return state;
  }

  try {
    state.raw = parseToml(state.text) as Record<string, unknown>;
  } catch (err) {
    state.rawError = errorMessage(err);
    return state;
  }

  try {
    state.parsed = parseTomlConfig(state.text);
  } catch (err) {
    state.parseError = errorMessage(err);
  }
  return state;
}

export function buildDoctorContext(options: DoctorOptions): DoctorContext {
  const home = homedir();
  const defaults = resolveDirectories();
  const toml = readTomlState(`${defaults.sycamore}/${TOML_FILE_NAME}`);

  let dirs = defaults;
  let dirsFromConfig = false;
  if (toml.parsed) {
    const { overrides } = applyLegacyProjectsAlias(
      toml.parsed.directories,
      toml.parsed.tasks.workspace_root,
    );
    dirs = resolveDirectories(overrides);
    dirsFromConfig = true;
  }

  return { options, version: PROJECT.VERSION, home, toml, dirs, dirsFromConfig };
}
