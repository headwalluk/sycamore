/**
 * Program-control tool (M46.1) — the inter-iteration directive channel.
 *
 * A program iteration uses `program_directive` to steer *itself*: declare it's
 * finished, park itself, escalate its model, retry sooner, or stash a little
 * scratch state for next time. This is the SAFE self-management channel,
 * distinct from the external `program_*` management tools (which address any
 * program by id and are deliberately kept out of a program's own tool set —
 * see the self-replication guard in run-iteration.ts).
 *
 * The tool does not mutate the program row. It records a typed `ProgramDirective`
 * into the iteration's sink (`ToolContext.program.recordDirective`); the executor
 * reads it back after the run and applies it deterministically (model / cadence /
 * pause / complete / vars). So this tool is the *transport* for the model's
 * structured decision — never the actuator.
 *
 * It is injected directly into a program iteration's tool list (never registered
 * globally, never in `[tools].enabled`), so it cannot reach a chat conversation.
 * Mirrors the retired task control tools (task_finish / task_block / …),
 * collapsed onto programs as a single typed directive.
 */

import { log } from "../lib/log.js";
import type { Tool, ToolContext, ToolResult } from "../tools/types.js";
import type { ProgramDirective } from "./types.js";

/** Floor on the one-off next-gap override — matches the create-time cadence floor. */
const MIN_NEXT_INTERVAL_SECONDS = 60;

export interface ProgramDirectiveInput {
  has_completed?: boolean;
  is_pause_requested?: boolean;
  next_model?: string;
  next_interval_seconds?: number;
  vars?: Record<string, unknown>;
}

export interface ProgramDirectiveOutput {
  recorded: boolean;
}

function errorResult(code: string, message: string): ToolResult<ProgramDirectiveOutput> {
  return { success: false, content: { recorded: false }, error: { code, message } };
}

export const programDirectiveTool: Tool<ProgramDirectiveInput, ProgramDirectiveOutput> = {
  name: "program_directive",
  description:
    "Steer THIS program after the current iteration. Call once, near the end of your run, to feed " +
    "the harness a control directive — it's applied deterministically before your next run. Every " +
    "field is optional; omit a field to leave that aspect unchanged.\n" +
    "  - has_completed: true — you are an until-done program and your work is finished. The program " +
    "moves to `completed` and never runs again. (A recurring program normally omits this — it just " +
    "does the iteration's work and stops; it'll fire again on schedule.)\n" +
    "  - is_pause_requested: true — park the program (status `paused`); it won't run again until an " +
    "operator resumes it. Use e.g. when a queue you drain is empty.\n" +
    "  - next_model: an alias to run SUBSEQUENT iterations on (e.g. escalate to a stronger model " +
    "after a failure).\n" +
    "  - next_interval_seconds: a ONE-OFF override of the gap before your next run only (e.g. retry " +
    `sooner). Minimum ${MIN_NEXT_INTERVAL_SECONDS}s. It does NOT change your configured schedule.\n` +
    "  - vars: a small object merged into your control scratch, carried into the next run (a retry " +
    "count, a phase marker). For control state only — domain data belongs in workspace files.\n" +
    "This only ever affects THIS program. It cannot touch any other program or create new ones.",
  input_schema: {
    type: "object",
    properties: {
      has_completed: {
        type: "boolean",
        description: "Declare an until-done program finished. Moves it to `completed` (terminal).",
      },
      is_pause_requested: {
        type: "boolean",
        description: "Park the program (status `paused`) until an operator resumes it.",
      },
      next_model: {
        type: "string",
        description: "Model alias for subsequent iterations (e.g. escalate after a failure).",
      },
      next_interval_seconds: {
        type: "integer",
        description: `One-off override of the gap before the next run only. Minimum ${MIN_NEXT_INTERVAL_SECONDS}s.`,
      },
      vars: {
        type: "object",
        description: "Small control-scratch key/values merged and carried into the next run.",
      },
    },
  },
  category: "control",
  capability_tags: [],
  required_scopes: [],
  available_in: ["conversation"], // programs dispatch under the conversation flow; injected per-iteration, never enabled in chat
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: false,

  toCanonicalSchema() {
    return { name: this.name, description: this.description, input_schema: this.input_schema };
  },

  async handler(input, ctx: ToolContext): Promise<ToolResult<ProgramDirectiveOutput>> {
    if (!ctx.program) {
      return errorResult(
        "NO_PROGRAM_CONTEXT",
        "program_directive is only callable inside a program iteration. It has no effect here.",
      );
    }

    if (input.has_completed === true && input.is_pause_requested === true) {
      return errorResult(
        "AMBIGUOUS_DIRECTIVE",
        "has_completed and is_pause_requested are mutually exclusive — a run either finishes for good or parks, not both.",
      );
    }

    if (input.next_interval_seconds !== undefined) {
      const seconds = input.next_interval_seconds;
      if (!Number.isInteger(seconds) || seconds < MIN_NEXT_INTERVAL_SECONDS) {
        return errorResult(
          "INVALID_INTERVAL",
          `next_interval_seconds must be an integer of at least ${MIN_NEXT_INTERVAL_SECONDS}.`,
        );
      }
    }

    // Build the typed directive — only the fields the model supplied. Booleans
    // are normalised to the executor's verb form (has_completed → complete).
    const directive: ProgramDirective = {};
    if (input.has_completed === true) directive.complete = true;
    if (input.is_pause_requested === true) directive.pause = true;
    if (typeof input.next_model === "string" && input.next_model.trim().length > 0) {
      directive.nextModel = input.next_model.trim();
    }
    if (input.next_interval_seconds !== undefined) {
      directive.nextIntervalSeconds = input.next_interval_seconds;
    }
    if (input.vars !== undefined) directive.vars = input.vars;

    ctx.program.recordDirective(directive);
    log.info("program directive recorded", {
      programId: ctx.program.id,
      complete: directive.complete ?? false,
      pause: directive.pause ?? false,
      nextModel: directive.nextModel ?? null,
      nextIntervalSeconds: directive.nextIntervalSeconds ?? null,
      hasVars: directive.vars !== undefined,
    });

    return { success: true, content: { recorded: true } };
  },
};

/** The program-iteration control protocol — injected into every program run. */
export const PROGRAM_CONTROL_TOOLS = [programDirectiveTool] as const;
