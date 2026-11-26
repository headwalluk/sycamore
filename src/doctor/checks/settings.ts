/**
 * Settings checks: compare the raw TOML with the settings registry.
 *
 * - **Unknown** settings and sections (typos, mostly), with a "did you mean".
 *   Older sections ignore unknown settings silently, so this is the only
 *   place a typo shows up. Warnings for now: making startup strict comes
 *   later.
 * - **Retired, deprecated and unused** settings, with the registry's note.
 * - **What's new**: settings you haven't set, from recent versions. A setting
 *   most agents should decide about is a warning; the rest are information.
 *
 * Works on the raw TOML, so it runs even when Sycamore's own parse rejects
 * the file.
 */

import {
  compareVersions,
  findRetiredSection,
  findSetting,
  SETTING_STATUS,
  SETTING_TYPE,
  SETTINGS,
  sectionMatches,
  type SettingDefinition,
} from "../../config/registry.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorOptions } from "../types.js";

/** How many minor versions back "what's new" looks by default. */
const NEW_SETTINGS_MINOR_WINDOW = 3;
/** The most edits a name may be from a real one to be suggested. */
const MAX_SUGGESTION_DISTANCE = 3;
const ARRAY_SECTION_SUFFIX = "[]";
const CONFIG_REFERENCE = "docs/configuration-reference.md";

function isTable(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

function isTableList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length > 0 && value.every(isTable);
}

function sectionLabel(section: readonly string[]): string {
  return section.join(".");
}

function settingLabel(section: readonly string[], key: string): string {
  return section.length > 0 ? `[${sectionLabel(section)}] ${key}` : key;
}

/** Whether a section is, or leads to, one the registry knows (`providers.x.models` leads to `providers.<name>.models.<id>`). */
function isKnownSectionPath(section: readonly string[]): boolean {
  return SETTINGS.some((entry) => {
    const parts = entry.section.split(".");
    const tableListPath =
      entry.type === SETTING_TYPE.tableList
        ? [...parts, `${entry.key}${ARRAY_SECTION_SUFFIX}`]
        : null;
    const candidates = tableListPath ? [parts, tableListPath] : [parts];
    return candidates.some(
      (candidate) =>
        candidate.length >= section.length &&
        sectionMatches(candidate.slice(0, section.length).join("."), section),
    );
  });
}

/** Levenshtein distance, for "did you mean". */
export function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (unusedValue, index) => index);
  for (let row = 1; row <= left.length; row++) {
    let diagonal = previous[0] ?? 0;
    previous[0] = row;
    for (let column = 1; column <= right.length; column++) {
      const above = previous[column] ?? 0;
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      previous[column] = Math.min(above + 1, (previous[column - 1] ?? 0) + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return previous[right.length] ?? 0;
}

/** The closest real setting name in the same section, if one is close enough. */
export function suggestSetting(section: readonly string[], key: string): string | undefined {
  const names = SETTINGS.filter(
    (entry) => sectionMatches(entry.section, section) && !entry.key.startsWith("<"),
  ).map((entry) => entry.key);
  let best: { name: string; distance: number } | undefined;
  for (const name of names) {
    const distance = editDistance(key.toLowerCase(), name.toLowerCase());
    const isCloser = best === undefined || distance < best.distance;
    if (isCloser) best = { name, distance };
  }
  const limit = Math.min(MAX_SUGGESTION_DISTANCE, Math.ceil(key.length / 3));
  return best && best.distance <= limit ? best.name : undefined;
}

function statusResult(
  section: readonly string[],
  key: string,
  entry: SettingDefinition,
): CheckResult | null {
  const label = settingLabel(section, key);
  switch (entry.status) {
    case SETTING_STATUS.current:
      return null;
    case SETTING_STATUS.deprecated:
      return { status: CHECK_STATUS.warn, message: `${label} is deprecated: ${entry.note ?? ""}` };
    case SETTING_STATUS.unused:
      return {
        status: CHECK_STATUS.warn,
        message: `${label} is set but does nothing: ${entry.note ?? ""}`,
      };
    case SETTING_STATUS.retired:
      return { status: CHECK_STATUS.warn, message: `${label} is retired: ${entry.note ?? ""}` };
  }
}

/** Walk the raw TOML and report every setting the registry doesn't know, or knows as not current. */
export function unknownAndRetiredResults(raw: Record<string, unknown>): CheckResult[] {
  const results: CheckResult[] = [];

  const walk = (section: string[], table: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(table)) {
      const childSection = [...section, key];
      if (isTable(value)) {
        const retired = findRetiredSection(childSection);
        if (retired) {
          results.push({
            status: CHECK_STATUS.error,
            message: `[${sectionLabel(childSection)}] is retired: ${retired.note}`,
          });
          continue;
        }
        if (!isKnownSectionPath(childSection)) {
          results.push({
            status: CHECK_STATUS.warn,
            message: `[${sectionLabel(childSection)}] isn't a section Sycamore knows, so everything in it is ignored`,
            fix: `check the name against ${CONFIG_REFERENCE}`,
          });
          continue;
        }
        walk(childSection, value);
        continue;
      }

      const arraySection = [...section, `${key}${ARRAY_SECTION_SUFFIX}`];
      const definition = findSetting(section, key);
      if (isTableList(value) && definition?.type === SETTING_TYPE.tableList) {
        for (const element of value) walk(arraySection, element);
        continue;
      }

      if (!definition) {
        const suggestion = suggestSetting(section, key);
        results.push({
          status: CHECK_STATUS.warn,
          message: `${settingLabel(section, key)} isn't a setting, so it's ignored${suggestion ? ` (did you mean ${suggestion}?)` : ""}`,
          fix: suggestion
            ? `rename it to ${suggestion}`
            : `check the name against ${CONFIG_REFERENCE}`,
        });
        continue;
      }
      const statusLine = statusResult(section, key, definition);
      if (statusLine) results.push(statusLine);
    }
  };

  walk([], raw);
  return results;
}

/** "since 0.62.x", or "in 1.x" for a cutoff at the end of the previous major. */
function describeCutoff(cutoff: string): string {
  const wholeMajor = /^(\d+)\.999\.999$/.exec(cutoff);
  return wholeMajor?.[1] !== undefined
    ? `in ${Number(wholeMajor[1]) + 1}.x`
    : `since ${cutoff.replace(/\.999$/, ".x")}`;
}

/**
 * The newest version "what's new" leaves out, by default: three minor versions back. Early in a
 * major (1.0.x to 1.2.x) that's everything before the major, so its own settings still show.
 */
export function defaultNewSettingsCutoff(version: string): string {
  const [major = 0, minor = 0] = version.split(".").map((part) => Number(part));
  const cutoffMinor = minor - NEW_SETTINGS_MINOR_WINDOW;
  const isEarlyInMajor = cutoffMinor < 0 && major > 0;
  const sameMajorCutoff = `${major}.${Math.max(0, cutoffMinor)}.999`;
  return isEarlyInMajor ? `${major - 1}.999.999` : sameMajorCutoff;
}

function isSet(raw: Record<string, unknown>, entry: SettingDefinition): boolean {
  let table: unknown = raw;
  for (const part of entry.section.split(".")) {
    table = isTable(table) ? table[part] : undefined;
  }
  return isTable(table) && table[entry.key] !== undefined;
}

/** Settings you haven't set, newest first, grouped by the version that added them. */
export function newSettingsResults(
  raw: Record<string, unknown>,
  options: DoctorOptions,
  version: string,
): CheckResult[] {
  const cutoff = options.all ? undefined : (options.since ?? defaultNewSettingsCutoff(version));
  const unset = SETTINGS.filter((entry) => {
    const isCurrent = entry.status === SETTING_STATUS.current;
    const isNamedSection =
      !entry.section.includes("<") && !entry.section.includes(ARRAY_SECTION_SUFFIX);
    const isRecent = cutoff === undefined || compareVersions(entry.since, cutoff) > 0;
    return isCurrent && isNamedSection && isRecent && !isSet(raw, entry);
  });

  const results: CheckResult[] = [];
  for (const entry of unset.filter((candidate) => candidate.decide)) {
    results.push({
      status: CHECK_STATUS.warn,
      message: `${settingLabel(entry.section.split("."), entry.key)} (new in ${entry.since}) isn't set, so it's ${entry.default ?? "unset"}: ${entry.summary}`,
      fix: "decide whether that's what you want, and set it either way",
    });
  }

  const byVersion = new Map<string, SettingDefinition[]>();
  for (const entry of unset) {
    byVersion.set(entry.since, [...(byVersion.get(entry.since) ?? []), entry]);
  }
  const versions = [...byVersion.keys()].sort((left, right) => compareVersions(right, left));
  for (const added of versions) {
    const names = (byVersion.get(added) ?? []).map((entry) =>
      settingLabel(entry.section.split("."), entry.key),
    );
    results.push({
      status: CHECK_STATUS.info,
      message: `added in ${added}, using defaults: ${names.join(", ")}`,
    });
  }
  if (unset.length === 0) {
    const scope = cutoff === undefined ? "" : ` ${describeCutoff(cutoff)}`;
    results.push({
      status: CHECK_STATUS.ok,
      message: `every setting added${scope} is set, or you've seen it`,
    });
  }
  return results;
}

export const settingsGroup: CheckGroup = {
  name: "Settings",
  run: (ctx) => {
    const raw = ctx.toml.raw;
    if (!raw) {
      return [{ status: CHECK_STATUS.skipped, message: "skipped: the config didn't load" }];
    }
    const problems = unknownAndRetiredResults(raw);
    if (problems.length === 0) {
      problems.push({
        status: CHECK_STATUS.ok,
        message: "every setting is one Sycamore knows and uses",
      });
    }
    return [...problems, ...newSettingsResults(raw, ctx.options, ctx.version)];
  },
};
