import { describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import {
  defaultNewSettingsCutoff,
  editDistance,
  newSettingsResults,
  suggestSetting,
  unknownAndRetiredResults,
} from "../src/doctor/checks/settings.js";
import type { DoctorOptions } from "../src/doctor/types.js";

function raw(toml: string): Record<string, unknown> {
  return parseToml(toml) as Record<string, unknown>;
}

function lines(results: { status: string; message: string }[]): string[] {
  return results.map((result) => `${result.status}: ${result.message}`);
}

const DEFAULT_OPTIONS: DoctorOptions = { all: false, live: false };

describe("unknownAndRetiredResults", () => {
  it("passes settings the registry knows, in named and placeholder sections", () => {
    const results = unknownAndRetiredResults(
      raw(`
[aliases]
default = "chat"
fast = "anthropic/claude-haiku-5-5"
[aliases.chat]
model = "anthropic/claude-haiku-5-5"
temperature = 0.4
[providers.anthropic]
api_key = "sk-ant-x"
[providers.local.models."llama3.2:3b"]
context_tokens = 8192
[memory.consolidation]
threshold_tokens = 40000
min_keep_turns = 16
[[daydream.periods]]
window = "09:00-12:00"
idle_minutes = 10
min_gap_minutes = 30
[[mcp.servers]]
name = "docs"
url = "https://example.com/mcp"
`),
    );
    expect(results).toEqual([]);
  });

  it("names a typo in an older section and suggests the real setting", () => {
    const results = unknownAndRetiredResults(
      raw("[memory.consolidation]\nthreshhold_tokens = 40000\n"),
    );
    expect(lines(results)).toEqual([
      "warn: [memory.consolidation] threshhold_tokens isn't a setting, so it's ignored (did you mean threshold_tokens?)",
    ]);
    expect(results[0]?.fix).toBe("rename it to threshold_tokens");
  });

  it("reports an unknown setting inside an array of tables", () => {
    const results = unknownAndRetiredResults(
      raw('[[mcp.servers]]\nname = "docs"\nurl = "https://x"\nenabeld = true\n'),
    );
    expect(lines(results)).toEqual([
      "warn: [mcp.servers[]] enabeld isn't a setting, so it's ignored (did you mean enabled?)",
    ]);
  });

  it("reports an unknown section once, not each setting in it", () => {
    const results = unknownAndRetiredResults(raw("[memmory]\nstrategy = 1\nother = 2\n"));
    expect(lines(results)).toEqual([
      "warn: [memmory] isn't a section Sycamore knows, so everything in it is ignored",
    ]);
  });

  it("explains retired, unused and deprecated settings", () => {
    const results = unknownAndRetiredResults(
      raw(`
[gateways.whatsapp]
enabled = true
[directories]
tools = "~/helpers"
[capture]
iterations = true
[tasks]
workspace_root = "~/Projects"
`),
    );
    expect(lines(results)).toEqual([
      expect.stringMatching(
        /^error: \[gateways\.whatsapp\] is retired: WhatsApp was removed in 0\.63\.0/,
      ),
      expect.stringMatching(/^warn: \[directories\] tools is retired: renamed to helpers/),
      "warn: [capture] iterations is set but does nothing: delete it",
      "warn: [tasks] workspace_root is deprecated: use [directories] projects instead",
    ]);
  });

  it("flags a top-level setting outside any section", () => {
    expect(lines(unknownAndRetiredResults(raw('locale = "en-GB"\n')))).toEqual([
      "warn: locale isn't a setting, so it's ignored",
    ]);
  });
});

describe("newSettingsResults", () => {
  it("warns about an unset setting most agents should decide on, and lists the rest", () => {
    const results = newSettingsResults(raw('[log]\nlevel = "info"\n'), DEFAULT_OPTIONS, "0.65.0");
    const text = lines(results);
    expect(text).toContainEqual(
      expect.stringMatching(
        /^warn: \[uploads\] enabled \(new in 0\.64\.0\) isn't set, so it's false/,
      ),
    );
    expect(text).toContainEqual(
      expect.stringMatching(/^info: added in 0\.64\.0, using defaults: .*\[uploads\] max_bytes/),
    );
    // 0.60.0 is outside the default window of three minor versions.
    expect(text.join("\n")).not.toMatch(/\[hub\] url/);
  });

  it("is quiet about settings you've set", () => {
    const results = newSettingsResults(
      raw(`
[uploads]
enabled = true
max_bytes = 1
extensions = ["png"]
scan = "off"
reminder_hours = 1
reminder_max_messages = 1
[attachments]
enabled = true
max_bytes = 1
retention_days = 1
max_per_conversation = 1
extensions = ["png"]
[http]
enabled = false
[housekeeping]
tempfiles_retention_hours = 24
[chat]
operators = []
[forms]
enabled = true
expiry_minutes = 60
`),
      DEFAULT_OPTIONS,
      "0.65.0",
    );
    expect(lines(results)).toEqual([
      expect.stringMatching(/^ok: every setting added since 0\.62\.x/),
    ]);
  });

  it("widens with --since and --all", () => {
    const since = lines(
      newSettingsResults(raw(""), { ...DEFAULT_OPTIONS, since: "0.59.0" }, "0.65.0"),
    );
    expect(since.join("\n")).toMatch(/\[hub\] url/);
    const all = lines(newSettingsResults(raw(""), { ...DEFAULT_OPTIONS, all: true }, "0.65.0"));
    expect(all.join("\n")).toMatch(/\[tools\] enabled/);
  });

  it("never lists retired, unused or placeholder-section settings as new", () => {
    const all = lines(
      newSettingsResults(raw(""), { ...DEFAULT_OPTIONS, all: true }, "0.65.0"),
    ).join("\n");
    expect(all).not.toMatch(
      /core_min_growth_tokens|idle_timeout_minutes|aliases\.<name>|daydream\.periods\[\]/,
    );
  });
});

describe("helpers", () => {
  it("measures edit distance", () => {
    expect(editDistance("threshhold_tokens", "threshold_tokens")).toBe(1);
    expect(editDistance("", "abc")).toBe(3);
  });

  it("suggests only a close name in the same section", () => {
    expect(suggestSetting(["memory", "consolidation"], "target_pc")).toBe("target_pct");
    expect(suggestSetting(["memory", "consolidation"], "completely_different")).toBeUndefined();
  });

  it("puts the default window three minor versions back", () => {
    expect(defaultNewSettingsCutoff("0.65.0")).toBe("0.62.999");
    expect(defaultNewSettingsCutoff("0.1.4")).toBe("0.0.999");
    expect(defaultNewSettingsCutoff("1.0.4")).toBe("0.999.999");
    expect(defaultNewSettingsCutoff("1.3.0")).toBe("1.0.999");
  });
});
