/**
 * Program management commands (M46.1).
 *
 * `list` and `runs` are read-only views, a thin observability surface
 * until the full M46.3 access layer lands.
 *
 * Terminology is strict: a
 * `cron` program has a wall-clock SCHEDULE; an `interval` program has a
 * finish-to-start CADENCE. The "Timing" column keeps them apart.
 */

import { readFileSync } from "node:fs";
import { Command } from "commander";
import type { Knex } from "knex";
import { config } from "../../config/index.js";
import { resolveOperatorPrincipal } from "../../db/bootstrap.js";
import { formatLocalTime } from "../../lib/local-time.js";
import { table, kv, localWithRelative, relativeTime, shortId } from "../format.js";
import {
  createProgram,
  getProgram,
  listPrograms,
  listProgramRuns,
  parseProgramRow,
  updateProgram,
  updateProgramNextRun,
  updateProgramStatus,
} from "../../programs/queries.js";
import {
  buildProgramCreate,
  buildProgramUpdate,
  hasAnyUpdateField,
  noUpdateFieldsError,
  type ProgramDeliveryMode,
  type ProgramUpdateInput,
} from "../../programs/config-input.js";
import { isTerminalStatus, recomputeNextRun } from "../../programs/operations.js";
import { describeNextRun } from "../../programs/run-times.js";
import { resolveSkipWhenNoNotes } from "../../programs/skip.js";
import {
  PROGRAM_ITERATION_MAX_TOOL_ROUNDS,
  type ProgramConversationMode,
  type ProgramRow,
  type ProgramShape,
} from "../../programs/types.js";
import { rethrowUnlessSyntaxError } from "../../lib/expected-errors.js";

/** One-line timing summary, terminology-strict (schedule vs cadence). */
function timingSummary(p: ProgramRow): string {
  switch (p.schedule_kind) {
    case "cron":
      return p.cron_expression ?? "?";
    case "interval":
      return `${p.interval_seconds ?? "?"}s cadence`;
    case "once":
      return `once @ ${p.run_at ?? "?"}`;
    case "daydream":
      return "daydream";
    default:
      return p.schedule_kind;
  }
}

/** The effective skip rule, marked when it's the conversation-mode default. */
function skipRuleLabel(p: ProgramRow): string {
  const parsed = parseProgramRow(p);
  const effective = resolveSkipWhenNoNotes(parsed) ? "yes" : "no";
  const isDefault = parsed.skipWhenNoNotes === null;
  return isDefault ? `${effective} (default for ${parsed.conversationMode})` : effective;
}

/** What `program resume` says when there's no next run: a daydream program has none by design. */
function noNextRunLabel(p: ProgramRow): string {
  if (p.schedule_kind === "daydream") return "when idle (daydream)";
  return "(none — check its schedule)";
}

/** The list's "Next run" cell: "in 4 minutes", "running now", "overdue by 6 minutes". */
function nextRunCell(p: ProgramRow): string {
  return describeNextRun(p.next_run_at, p.running_since, new Date()) ?? "-";
}

/**
 * The detail views' "Next run": local time plus the next-run wording, e.g.
 * "Thu 2026-10-15 10:04 BST (in 4 minutes)".
 */
function nextRunDetail(p: ProgramRow): string {
  const nextRunAt = p.next_run_at;
  if (nextRunAt === null) return noNextRunLabel(p);
  const wording = describeNextRun(nextRunAt, p.running_since, new Date());
  return `${formatLocalTime(nextRunAt)} (${wording ?? "-"})`;
}

/** Parse a stored JSON array column; an absent/malformed value reads as empty. */
function parseJsonArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch (error) {
    rethrowUnlessSyntaxError(error);
    return [];
  }
}

/** Parse a stored JSON object column; an absent/malformed value reads as empty. */
function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch (error) {
    rethrowUnlessSyntaxError(error);
    return {};
  }
}

/** Resolve a program by exact id or a unique short-id prefix. */
async function resolveProgram(db: Knex, id: string): Promise<ProgramRow | null> {
  const exact = await getProgram(db, id);
  if (exact) return exact;

  const candidates = (await db("programs").where("id", "like", `${id}%`)) as ProgramRow[];
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    throw new Error(`Ambiguous ID prefix "${id}" — matches ${candidates.length} programs.`);
  }
  return null;
}

// ── create / update flag handling ─────────────────────────────────

/** Read stdin when `--prompt-file` is this. */
const STDIN_PATH = "-";
/** File descriptor 0: stdin. */
const STDIN_FD = 0;

/** The flags `program create` and `program update` share, as Commander hands them over. */
interface ProgramCliOptions {
  prompt?: string;
  promptFile?: string;
  schedule?: string;
  timezone?: string;
  cadence?: string;
  runAt?: string;
  daydream?: boolean;
  shape?: string;
  description?: string;
  model?: string;
  allowedTools?: string;
  delivery?: string;
  conversationMode?: string;
  skipWhenNoNotes?: boolean;
  maxIterationSeconds?: string;
  maxToolRounds?: string;
  workspace?: string;
}

/**
 * The shared input fields, less `name` (create requires it; update may change
 * it). The CLI never sends a null `max_tool_rounds`: 0 clears it on update.
 */
type ProgramConfigFields = Omit<ProgramUpdateInput, "id" | "name" | "max_tool_rounds"> & {
  max_tool_rounds?: number;
};

type FlagResult<T> = { ok: true; value: T } | { ok: false; message: string };

/** Add the configuration flags `create` and `update` have in common. */
function addConfigOptions(command: Command): Command {
  return command
    .option("--prompt-file <path>", "Read the prompt from a file ('-' for stdin)")
    .option("--prompt <text>", "The prompt, inline (for short ones)")
    .option("--schedule <cron>", "Timing: a wall-clock SCHEDULE (5-field crontab)")
    .option("--timezone <tz>", "IANA timezone for --schedule (default: the host's)")
    .option("--cadence <seconds>", "Timing: a finish-to-start CADENCE in seconds (min 60)")
    .option("--run-at <iso>", "Timing: run once at this ISO-8601 instant")
    .option("--daydream", "Timing: run when the agent is idle (the daydream schedule)")
    .option("--shape <shape>", "recurring, queue_drain or once")
    .option("--description <text>", "Longer description ('' clears it on update)")
    .option("--model <alias>", "Model alias each run uses")
    .option("--allowed-tools <list>", "Comma-separated tools each run may call")
    .option("--delivery <mode>", "auto or silent")
    .option("--conversation-mode <mode>", "ephemeral or monologue")
    .option("--skip-when-no-notes", "Skip a run when no note_to_self notes are waiting")
    .option("--no-skip-when-no-notes", "Run even when no notes are waiting")
    .option("--max-iteration-seconds <n>", "Per-run wall-clock timeout")
    .option("--max-tool-rounds <n>", "Per-run tool-round cap (0 clears it on update)")
    .option("--workspace <path>", "Workspace directory ('' clears it on update)");
}

/** The prompt from `--prompt-file` or `--prompt`, or undefined when neither is given. */
function readPromptOption(opts: ProgramCliOptions): FlagResult<string | undefined> {
  const hasFile = opts.promptFile !== undefined;
  const hasInline = opts.prompt !== undefined;
  if (hasFile && hasInline) {
    return { ok: false, message: "Give --prompt-file or --prompt, not both." };
  }
  if (hasInline) return { ok: true, value: opts.prompt };
  if (!hasFile) return { ok: true, value: undefined };

  const path = opts.promptFile as string;
  try {
    const source = path === STDIN_PATH ? STDIN_FD : path;
    const text = readFileSync(source, "utf8");
    // A file's trailing newline isn't part of the prompt, and would count against the cap.
    return { ok: true, value: text.replace(/\s+$/, "") };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `Cannot read the prompt file "${path}": ${reason}` };
  }
}

/** A numeric flag. Range and whole-number checks belong to the shared rules. */
function parseNumberOption(flag: string, raw: string | undefined): FlagResult<number | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const value = Number(raw);
  if (raw.trim().length === 0 || !Number.isFinite(value)) {
    return { ok: false, message: `${flag} must be a number. Got "${raw}".` };
  }
  return { ok: true, value };
}

/** A comma-separated tool list. An empty list is refused rather than read as "no tools". */
function parseToolList(raw: string | undefined): FlagResult<string[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const tools = raw
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tools.length === 0) {
    return { ok: false, message: "--allowed-tools needs at least one tool name." };
  }
  return { ok: true, value: tools };
}

/**
 * Turn the shared flags into the tool's input shape. Enum values are passed
 * through as given: the shared rules reject anything invalid with the same
 * message the tools give.
 */
function parseConfigOptions(opts: ProgramCliOptions): FlagResult<ProgramConfigFields> {
  const prompt = readPromptOption(opts);
  if (!prompt.ok) return prompt;
  const cadence = parseNumberOption("--cadence", opts.cadence);
  if (!cadence.ok) return cadence;
  const maxIteration = parseNumberOption("--max-iteration-seconds", opts.maxIterationSeconds);
  if (!maxIteration.ok) return maxIteration;
  const maxToolRounds = parseNumberOption("--max-tool-rounds", opts.maxToolRounds);
  if (!maxToolRounds.ok) return maxToolRounds;
  const allowedTools = parseToolList(opts.allowedTools);
  if (!allowedTools.ok) return allowedTools;

  return {
    ok: true,
    value: {
      prompt: prompt.value,
      schedule: opts.schedule,
      timezone: opts.timezone,
      cadence_seconds: cadence.value,
      run_at: opts.runAt,
      daydream: opts.daydream,
      shape: opts.shape as ProgramShape | undefined,
      description: opts.description,
      model_alias: opts.model,
      allowed_tools: allowedTools.value,
      delivery_mode: opts.delivery as ProgramDeliveryMode | undefined,
      conversation_mode: opts.conversationMode as ProgramConversationMode | undefined,
      skip_when_no_notes: opts.skipWhenNoNotes,
      max_iteration_seconds: maxIteration.value,
      max_tool_rounds: maxToolRounds.value,
      workspace_path: opts.workspace,
    },
  };
}

/**
 * The owner for a new program: the principal named by `--owner` (exact id or
 * unique prefix), or the operator principal the scheduler and gateways use.
 */
async function resolveOwner(
  db: Knex,
  requested: string | undefined,
): Promise<{ ok: true; id: string } | { ok: false; message: string }> {
  if (requested === undefined) {
    try {
      return { ok: true, id: await resolveOperatorPrincipal(db, config.env) };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  const exact = (await db("principals").where("id", requested).first()) as
    { id: string } | undefined;
  if (exact) return { ok: true, id: exact.id };

  const candidates = (await db("principals").where("id", "like", `${requested}%`)) as Array<{
    id: string;
  }>;
  if (candidates.length === 1) return { ok: true, id: candidates[0].id };
  if (candidates.length > 1) {
    return {
      ok: false,
      message: `Ambiguous principal prefix "${requested}": matches ${candidates.length} principals.`,
    };
  }
  return { ok: false, message: `Principal "${requested}" not found.` };
}

/** Print an error and set a failing exit code. */
function reportCliError(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

export function registerProgramCommands(program: Command, db: Knex): void {
  const cmd = program.command("program").description("Manage programs (M46)");

  // ── list ────────────────────────────────────────────────────────
  cmd
    .command("list")
    .description("List programs")
    .option("--all", "Include terminal programs (completed/cancelled/failed)", false)
    .action(async (opts: { all: boolean }) => {
      const rows = await listPrograms(db, {});
      const terminal = new Set(["completed", "cancelled", "failed"]);
      const visible = opts.all ? rows : rows.filter((r) => !terminal.has(r.status));

      if (visible.length === 0) {
        console.log(opts.all ? "No programs found." : "No active programs. Use --all to see all.");
        return;
      }

      const data = visible.map((r) => [
        shortId(r.id),
        r.name,
        r.shape,
        timingSummary(r),
        r.status,
        r.model_alias,
        String(r.run_count),
        r.last_status ?? "-",
        nextRunCell(r),
      ]);
      console.log(
        table(
          ["ID", "Name", "Shape", "Timing", "Status", "Model", "Runs", "Last", "Next run"],
          data,
        ),
      );
    });

  // ── runs ────────────────────────────────────────────────────────
  cmd
    .command("runs <id>")
    .description("Show a program's recent run history")
    .option("--limit <n>", "Max runs to show", "20")
    .action(async (id: string, opts: { limit: string }) => {
      let prog: ProgramRow | null;
      try {
        prog = await resolveProgram(db, id);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      if (!prog) {
        console.error(`Program "${id}" not found.`);
        process.exitCode = 1;
        return;
      }

      const limit = Number.parseInt(opts.limit, 10) || 20;
      const runs = await listProgramRuns(db, prog.id, { limit });
      console.log(`Program: ${prog.name} (${shortId(prog.id)}) — ${runs.length} run(s) shown\n`);
      if (runs.length === 0) {
        console.log("No runs yet.");
        return;
      }

      const data = runs.map((r) => [
        String(r.sequence),
        r.status,
        relativeTime(r.started_at),
        r.model_alias ?? "-",
        r.delivered === 1 ? "yes" : r.delivered === 0 ? "no" : "-",
        r.error ? r.error.slice(0, 40) : "-",
      ]);
      console.log(table(["#", "Status", "Started", "Model", "Sent", "Error"], data));
    });

  // ── pause / resume / cancel ─────────────────────────────────────
  //
  // The admin-CLI mirror of the chat-side program_pause/resume/cancel tools.
  // Same state transitions (shared via programs/operations.ts), reported as
  // console output rather than a ToolResult. No ownership check — the operator
  // running the CLI has admin authority over every program on the node.

  /** Resolve a program for a mutating subcommand, printing + exiting on miss. */
  async function resolveOrReport(id: string): Promise<ProgramRow | null> {
    try {
      const prog = await resolveProgram(db, id);
      if (!prog) {
        console.error(`Program "${id}" not found.`);
        process.exitCode = 1;
        return null;
      }
      return prog;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return null;
    }
  }

  // ── show ────────────────────────────────────────────────────────
  // The admin-CLI counterpart of the agent-facing program_show tool: full
  // detail of one program — config, timing, scope, and the prompt itself.
  // Timestamps are shown raw (ISO) rather than relative, since this is the
  // "investigate it closely" view where precision matters.
  cmd
    .command("show <id>")
    .description("Show full detail of one program (config, timing, scope, prompt)")
    .action(async (id: string) => {
      const prog = await resolveOrReport(id);
      if (!prog) return;

      const allowed =
        prog.allowed_tools == null
          ? "(global default set)"
          : parseJsonArray(prog.allowed_tools).join(", ") || "(none)";

      const rows: Array<[string, string]> = [
        ["ID", prog.id],
        ["Name", prog.name],
        ["Description", prog.description ?? "-"],
        ["Shape", prog.shape],
        ["Status", prog.status],
        ["Timing", timingSummary(prog)],
      ];
      if (prog.timezone) rows.push(["Timezone", prog.timezone]);
      rows.push(
        ["Model", prog.model_alias],
        ["Owner", shortId(prog.owner_principal_id)],
        ["Delivery", prog.delivery_mode],
        ["Conversation", prog.conversation_mode],
        ["Skip when no notes", skipRuleLabel(prog)],
        ["Allowed tools", allowed],
        ["Workspace", prog.workspace_path ?? "-"],
        ["Max iter (s)", String(prog.max_iteration_seconds)],
        [
          "Max tool rounds",
          prog.max_tool_rounds == null
            ? `${PROGRAM_ITERATION_MAX_TOOL_ROUNDS} (default)`
            : String(prog.max_tool_rounds),
        ],
        ["Runs", String(prog.run_count)],
        [
          "Last run",
          prog.last_run_at
            ? `${localWithRelative(prog.last_run_at)}, ${prog.last_status ?? "-"}`
            : "-",
        ],
        ["Next run", nextRunDetail(prog)],
        ["Created", localWithRelative(prog.created_at)],
        ["Updated", localWithRelative(prog.updated_at)],
      );
      if (prog.running_since) rows.push(["Running since", localWithRelative(prog.running_since)]);
      if (prog.completed_at) rows.push(["Completed", localWithRelative(prog.completed_at)]);

      console.log(kv(rows));

      const vars = parseJsonObject(prog.vars);
      if (Object.keys(vars).length > 0) {
        console.log(`\nVars:\n${JSON.stringify(vars, null, 2)}`);
      }

      console.log(`\nPrompt:\n${prog.prompt}`);
    });

  // ── create / update ─────────────────────────────────────────────
  //
  // The admin-CLI counterparts of program_create / program_update (M46.4).
  // The same rules apply (shared via programs/config-input.ts); the CLI only
  // turns flags into the tool's input shape and prints the result. The point
  // is a prompt the operator wrote, read from a file, reaching the program
  // word for word.

  const createCmd = cmd
    .command("create")
    .description("Create a program, owned by the operator unless --owner says otherwise")
    .requiredOption("--name <name>", "Short human-readable name")
    .option("--owner <principal>", "Owning principal id or unique prefix (default: the operator)");
  addConfigOptions(createCmd);
  createCmd.action(async (opts: ProgramCliOptions & { name: string; owner?: string }) => {
    const parsed = parseConfigOptions(opts);
    if (!parsed.ok) return reportCliError(parsed.message);
    const fields = parsed.value;
    if (fields.prompt === undefined) {
      return reportCliError("Give the prompt with --prompt-file <path> or --prompt <text>.");
    }

    const built = buildProgramCreate({ ...fields, name: opts.name, prompt: fields.prompt });
    if (!built.ok) return reportCliError(`${built.error.code}: ${built.error.message}`);

    const owner = await resolveOwner(db, opts.owner);
    if (!owner.ok) return reportCliError(owner.message);

    const { id } = await createProgram(db, {
      ...built.value.fields,
      ownerPrincipalId: owner.id,
    });
    console.log(
      kv([
        ["Created", `${built.value.name} (${shortId(id)})`],
        ["ID", id],
        ["Shape", built.value.shape],
        ["Timing", built.value.timingSummary],
        ["Owner", shortId(owner.id)],
        [
          "Next run",
          built.value.nextRunAt ? localWithRelative(built.value.nextRunAt) : "when idle (daydream)",
        ],
      ]),
    );
  });

  const updateCmd = cmd
    .command("update <id>")
    .description("Change a program in place; only the options given change")
    .option("--name <name>", "New name");
  addConfigOptions(updateCmd);
  updateCmd.action(async (id: string, opts: ProgramCliOptions & { name?: string }) => {
    const parsed = parseConfigOptions(opts);
    if (!parsed.ok) return reportCliError(parsed.message);
    const input = { ...parsed.value, name: opts.name };
    if (!hasAnyUpdateField(input)) return reportCliError(noUpdateFieldsError().message);

    const prog = await resolveOrReport(id);
    if (!prog) return;

    const built = buildProgramUpdate(prog, input);
    if (!built.ok) return reportCliError(`${built.error.code}: ${built.error.message}`);

    await updateProgram(db, prog.id, built.value.patch);
    const refreshed = (await getProgram(db, prog.id)) ?? prog;
    console.log(
      kv([
        ["Updated", `${built.value.name} (${shortId(prog.id)})`],
        ["Changed", built.value.changed.join(", ")],
        ["Timing", built.value.timingSummary],
        ["Status", prog.status],
        ["Next run", nextRunDetail(refreshed)],
      ]),
    );
  });

  cmd
    .command("pause <id>")
    .description("Pause an active program (reversible; keeps its prompt + timing)")
    .action(async (id: string) => {
      const prog = await resolveOrReport(id);
      if (!prog) return;
      if (isTerminalStatus(prog.status)) {
        console.error(`Program "${prog.name}" is ${prog.status} and cannot be paused.`);
        process.exitCode = 1;
        return;
      }
      if (prog.status === "paused") {
        console.log(`Program "${prog.name}" (${shortId(prog.id)}) is already paused.`);
        return;
      }
      await updateProgramStatus(db, prog.id, "paused");
      await updateProgramNextRun(db, prog.id, null);
      console.log(`Program "${prog.name}" (${shortId(prog.id)}) paused.`);
    });

  cmd
    .command("resume <id>")
    .description("Resume a paused program, recomputing its next run from now")
    .action(async (id: string) => {
      const prog = await resolveOrReport(id);
      if (!prog) return;
      if (isTerminalStatus(prog.status)) {
        console.error(`Program "${prog.name}" is ${prog.status} and cannot be resumed.`);
        process.exitCode = 1;
        return;
      }
      if (prog.status === "active") {
        console.log(`Program "${prog.name}" (${shortId(prog.id)}) is already active.`);
        return;
      }
      const nextRunAt = recomputeNextRun(prog);
      await updateProgramStatus(db, prog.id, "active");
      await updateProgramNextRun(db, prog.id, nextRunAt);
      console.log(
        `Program "${prog.name}" (${shortId(prog.id)}) resumed. Next run: ${nextRunAt ? localWithRelative(nextRunAt) : noNextRunLabel(prog)}.`,
      );
    });

  cmd
    .command("cancel <id>")
    .description("Cancel a program for good (terminal; the row is kept for history)")
    .action(async (id: string) => {
      const prog = await resolveOrReport(id);
      if (!prog) return;
      if (isTerminalStatus(prog.status)) {
        console.log(`Program "${prog.name}" (${shortId(prog.id)}) is already ${prog.status}.`);
        return;
      }
      await updateProgramStatus(db, prog.id, "cancelled");
      await updateProgramNextRun(db, prog.id, null);
      console.log(`Program "${prog.name}" (${shortId(prog.id)}) cancelled.`);
    });

  // ── delete ──────────────────────────────────────────────────────
  //
  // Hard removal — deliberately admin-CLI only (the chat tools can pause/cancel
  // but never delete). Refuses to delete an active program without --force, so
  // a live program is paused/cancelled first. Removes the program's run history
  // alongside it (program_runs FK-references programs).

  cmd
    .command("delete <id>")
    .description("Permanently delete a program and its run history (admin-only)")
    .option("--force", "Skip the active-program guard", false)
    .action(async (id: string, opts: { force: boolean }) => {
      const prog = await resolveOrReport(id);
      if (!prog) return;
      if (prog.status === "active" && !opts.force) {
        console.error(
          `Program "${prog.name}" is active. Pause or cancel it first, or re-run with --force.`,
        );
        process.exitCode = 1;
        return;
      }
      const runsDeleted = await db("program_runs").where("program_id", prog.id).delete();
      await db("programs").where("id", prog.id).delete();
      console.log(
        kv([
          ["Deleted", `${prog.name} (${shortId(prog.id)})`],
          ["Status was", prog.status],
          ["Runs removed", String(runsDeleted)],
        ]),
      );
    });
}
