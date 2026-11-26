import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  compareVersions,
  findSetting,
  RETIRED_SECTIONS,
  SETTING_STATUS,
  SETTING_TYPE,
  SETTINGS,
  sectionMatches,
} from "../src/config/registry.js";
import { PROJECT } from "../src/constants.js";

const TEMPLATE_PATH = "templates/sycamore-sample.toml";

interface TemplateSetting {
  /** Section path segments; an array of tables ends in "[]" (["mcp", "servers[]"]). */
  section: string[];
  key: string;
  line: number;
}

/** A TOML header's path segments, keeping a quoted segment whole. */
function headerSegments(header: string): string[] {
  const segments = header.match(/"[^"]*"|[^.]+/g) ?? [];
  return segments.map((segment) => segment.replace(/^"|"$/g, ""));
}

/** Every `[section]` + `key = …` in the template, commented-out ones included. */
function templateSettings(): TemplateSetting[] {
  const found: TemplateSetting[] = [];
  let section: string[] | null = null;
  const rawLines = readFileSync(TEMPLATE_PATH, "utf-8").split("\n");
  for (const [index, rawLine] of rawLines.entries()) {
    const body = rawLine.trim().replace(/^#\s?/, "");
    const header = body.match(/^(\[\[?)([A-Za-z0-9_.\-"/:]+)\]\]?\s*(#.*)?$/);
    if (header) {
      const segments = headerSegments(header[2] ?? "");
      if (header[1] === "[[") segments[segments.length - 1] += "[]";
      section = segments;
      continue;
    }
    const assignment = body.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (assignment && section !== null) {
      found.push({ section, key: assignment[1] ?? "", line: index + 1 });
    }
  }
  return found;
}

function label(entry: TemplateSetting): string {
  return `line ${entry.line}: [${entry.section.join(".")}] ${entry.key}`;
}

describe("settings registry", () => {
  it("knows every setting in the sample template", () => {
    const unknown = templateSettings()
      .filter((entry) => findSetting(entry.section, entry.key) === undefined)
      .map(label);
    expect(unknown).toEqual([]);
  });

  it("has every current setting in the sample template", () => {
    const documented = templateSettings();
    const missing = SETTINGS.filter((entry) => entry.status === SETTING_STATUS.current)
      .filter((entry) => {
        // A list of tables is documented by its [[section.key]] block.
        if (entry.type === SETTING_TYPE.tableList) {
          return !documented.some(
            (doc) => doc.section.join(".") === `${entry.section}.${entry.key}[]`,
          );
        }
        return !documented.some(
          (doc) =>
            sectionMatches(entry.section, doc.section) &&
            (entry.key === doc.key || entry.key === "<name>"),
        );
      })
      .map((entry) => `[${entry.section}] ${entry.key}`);
    expect(missing).toEqual([]);
  });

  it("doesn't advertise settings that have no effect", () => {
    const advertised = templateSettings()
      .filter((doc) => findSetting(doc.section, doc.key)?.status !== SETTING_STATUS.current)
      .map(label);
    expect(advertised).toEqual([]);
  });

  it("lists each setting once", () => {
    const names = SETTINGS.map((entry) => `${entry.section}.${entry.key}`);
    expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
  });

  it("dates no setting after the next minor release", () => {
    // A setting added during a milestone carries the release it will ship in,
    // which is one minor ahead of package.json until the release bumps it.
    const [major, minor] = PROJECT.VERSION.split(".").map(Number);
    const nextMinor = `${major}.${minor + 1}.0`;
    const future = SETTINGS.filter((entry) => compareVersions(entry.since, nextMinor) > 0).map(
      (entry) => `[${entry.section}] ${entry.key} since ${entry.since}`,
    );
    expect(future).toEqual([]);
  });

  it("explains every deprecated, unused and retired setting", () => {
    const unexplained = SETTINGS.filter(
      (entry) => entry.status !== SETTING_STATUS.current && !entry.note,
    ).map((entry) => `[${entry.section}] ${entry.key}`);
    expect(unexplained).toEqual([]);
    expect(RETIRED_SECTIONS.every((section) => section.note.length > 0)).toBe(true);
  });
});

describe("sectionMatches", () => {
  it("matches placeholders against one segment each", () => {
    expect(sectionMatches("aliases.<name>", ["aliases", "chat"])).toBe(true);
    expect(
      sectionMatches("providers.<name>.models.<id>", ["providers", "x", "models", "llama3.2:3b"]),
    ).toBe(true);
    expect(sectionMatches("aliases.<name>", ["aliases"])).toBe(false);
    expect(sectionMatches("memory.core", ["memory", "dream"])).toBe(false);
  });
});

describe("compareVersions", () => {
  it("compares numerically and ignores a pre-release suffix", () => {
    expect(compareVersions("0.9.0", "0.10.0")).toBe(-1);
    expect(compareVersions("0.52.0-rc.1", "0.52.0")).toBe(0);
    expect(compareVersions("1.0.0", "0.65.0")).toBe(1);
  });
});
