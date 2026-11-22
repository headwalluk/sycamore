import { describe, expect, it } from "vitest";
import { programDirectiveTool } from "../src/programs/control-tools.js";
import type { ToolContext } from "../src/tools/types.js";
import type { ProgramDirective } from "../src/programs/types.js";

/**
 * program_directive is the program self-management channel: it records a typed
 * directive into the iteration sink (it never mutates the program row — the
 * executor applies the directive after the run). See run-iteration.ts.
 */

/** Build a ctx whose program sink captures into the returned `recorded` array. */
function makeCtx(): { ctx: ToolContext; recorded: ProgramDirective[] } {
  const recorded: ProgramDirective[] = [];
  const ctx: ToolContext = {
    env: "development",
    flow: "conversation",
    program: {
      id: "prog-1",
      recordDirective: (directive) => {
        recorded.push(directive);
      },
    },
  };
  return { ctx, recorded };
}

describe("program_directive", () => {
  it("records a completion directive (has_completed → complete)", async () => {
    const { ctx, recorded } = makeCtx();
    const result = await programDirectiveTool.handler({ has_completed: true }, ctx);

    expect(result.success).toBe(true);
    expect(recorded).toEqual([{ complete: true }]);
  });

  it("records a pause directive (is_pause_requested → pause)", async () => {
    const { ctx, recorded } = makeCtx();
    await programDirectiveTool.handler({ is_pause_requested: true }, ctx);
    expect(recorded).toEqual([{ pause: true }]);
  });

  it("records model escalation, a one-off interval, and scratch vars together", async () => {
    const { ctx, recorded } = makeCtx();
    await programDirectiveTool.handler(
      { next_model: " codemax ", next_interval_seconds: 120, vars: { retries: 2 } },
      ctx,
    );
    expect(recorded).toEqual([
      { nextModel: "codemax", nextIntervalSeconds: 120, vars: { retries: 2 } },
    ]);
  });

  it("only carries the fields the model supplied (an omitted field is left unchanged)", async () => {
    const { ctx, recorded } = makeCtx();
    await programDirectiveTool.handler({ has_completed: false, next_model: "" }, ctx);
    // has_completed:false is not a completion; empty next_model is ignored.
    expect(recorded).toEqual([{}]);
  });

  it("rejects has_completed + is_pause_requested together as ambiguous", async () => {
    const { ctx, recorded } = makeCtx();
    const result = await programDirectiveTool.handler(
      { has_completed: true, is_pause_requested: true },
      ctx,
    );
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("AMBIGUOUS_DIRECTIVE");
    expect(recorded).toHaveLength(0);
  });

  it("rejects a sub-floor next_interval_seconds", async () => {
    const { ctx, recorded } = makeCtx();
    const result = await programDirectiveTool.handler({ next_interval_seconds: 30 }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("INVALID_INTERVAL");
    expect(recorded).toHaveLength(0);
  });

  it("rejects a non-integer next_interval_seconds", async () => {
    const { ctx, recorded } = makeCtx();
    const result = await programDirectiveTool.handler({ next_interval_seconds: 90.5 }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("INVALID_INTERVAL");
    expect(recorded).toHaveLength(0);
  });

  it("fails safe when no program context is present (e.g. a non-program flow)", async () => {
    const recorded: ProgramDirective[] = [];
    const ctx: ToolContext = { env: "development", flow: "conversation" };
    const result = await programDirectiveTool.handler({ has_completed: true }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("NO_PROGRAM_CONTEXT");
    expect(recorded).toHaveLength(0);
  });
});
