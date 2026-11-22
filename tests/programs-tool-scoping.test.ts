import { describe, expect, it } from "vitest";
import {
  PROGRAM_SELF_REPLICATION_TOOLS,
  resolveProgramTools,
  resolveProgramToolRounds,
} from "../src/programs/run-iteration.js";
import {
  PROGRAM_ITERATION_MAX_TOOL_ROUNDS,
  PROGRAM_MAX_TOOL_ROUNDS_CEILING,
} from "../src/programs/types.js";
import type { CanonicalToolDef } from "../src/providers/types.js";

/**
 * A program iteration must never be offered the self-replication meta-tools by
 * default — a scheduled prompt that can schedule more prompts span up a
 * duplicate `* * * * *` cron on Coop's first live fire.
 */

function tool(name: string): CanonicalToolDef {
  return { name, description: name, input_schema: {} };
}

const ENABLED: CanonicalToolDef[] = [
  tool("shell_exec"),
  tool("web_fetch"),
  tool("program_list"),
  tool("program_show"),
  tool("program_create"),
  tool("program_update"),
];

function depsWith(enabled: CanonicalToolDef[]): { getEnabledTools: () => CanonicalToolDef[] } {
  return { getEnabledTools: () => enabled };
}

describe("resolveProgramTools — self-replication scoping", () => {
  it("strips scheduling meta-tools from the default (allowedTools=null) set", () => {
    const resolved = resolveProgramTools(depsWith(ENABLED), { allowedTools: null });
    const names = resolved.map((t) => t.name);

    expect(names).toContain("shell_exec");
    expect(names).toContain("web_fetch");
    // read-only inventory tools are NOT self-replication — they stay.
    expect(names).toContain("program_list");
    expect(names).toContain("program_show");
    // mutating scheduling tools are stripped.
    expect(names).not.toContain("program_create");
    expect(names).not.toContain("program_update");
  });

  it("honors an explicit allowed_tools set as deliberate opt-in, meta-tools included", () => {
    const resolved = resolveProgramTools(depsWith(ENABLED), {
      allowedTools: ["shell_exec", "program_create"],
    });
    const names = resolved.map((t) => t.name);

    expect(names).toEqual(["shell_exec", "program_create"]);
  });

  it("an explicit set that omits a meta-tool still excludes it", () => {
    const resolved = resolveProgramTools(depsWith(ENABLED), {
      allowedTools: ["web_fetch"],
    });
    expect(resolved.map((t) => t.name)).toEqual(["web_fetch"]);
  });

  it("keeps shell_exec / secret_set out of the exclusion set (narrowing those is create-time scope)", () => {
    expect(PROGRAM_SELF_REPLICATION_TOOLS.has("shell_exec")).toBe(false);
    expect(PROGRAM_SELF_REPLICATION_TOOLS.has("secret_set")).toBe(false);
  });
});

describe("resolveProgramToolRounds — per-program cap", () => {
  it("uses the program default when maxToolRounds is null", () => {
    expect(resolveProgramToolRounds({ maxToolRounds: null })).toBe(
      PROGRAM_ITERATION_MAX_TOOL_ROUNDS,
    );
  });

  it("honors an explicit per-program value", () => {
    expect(resolveProgramToolRounds({ maxToolRounds: 100 })).toBe(100);
  });

  it("clamps a value above the ceiling down to the ceiling", () => {
    expect(resolveProgramToolRounds({ maxToolRounds: 10_000 })).toBe(
      PROGRAM_MAX_TOOL_ROUNDS_CEILING,
    );
  });

  it("floors a zero/negative legacy value to at least 1 round", () => {
    expect(resolveProgramToolRounds({ maxToolRounds: 0 })).toBe(1);
    expect(resolveProgramToolRounds({ maxToolRounds: -5 })).toBe(1);
  });

  it("the default is higher than the conversational cap it used to inherit (20)", () => {
    // Regression guard for the bug this fixes: programs must not silently run on
    // the low chat default.
    expect(PROGRAM_ITERATION_MAX_TOOL_ROUNDS).toBeGreaterThan(20);
  });
});
