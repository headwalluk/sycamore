/**
 * Config-free entry point for `sycamore doctor` (M57).
 *
 * Doctor must survive the config it diagnoses. The full CLI
 * (`src/cli/index.ts`) imports modules that pull in `src/config/index.ts`,
 * which validates `sycamore.toml` at import time and throws on any problem,
 * so a doctor inside it would die before its first line on exactly the
 * configs it exists to diagnose. This entry imports nothing that reaches
 * the config module or the logger; `tests/doctor-imports.test.ts` checks.
 *
 * `bin/sycamore` dispatches here when `argv[2] === "doctor"`.
 */

import { Command } from "commander";
import { PROJECT } from "../constants.js";
import { SLIM_ENTRY_COMMANDS } from "./root-program.js";
import { buildDoctorContext } from "../doctor/context.js";
import { DOCTOR_CHECK_GROUPS } from "../doctor/groups.js";
import { DOCTOR_EXIT, exitStatusFor, renderJson, renderText, runChecks } from "../doctor/report.js";

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

const program = new Command();
program.name("sycamore").description("Sycamore health check").version(PROJECT.VERSION);

program
  .command("doctor")
  .description(SLIM_ENTRY_COMMANDS.doctor)
  .option("--json", "print the results as JSON")
  .option("--all", "list every setting you haven't set, not just recent ones")
  .option("--since <version>", "list settings you haven't set that were added after this version")
  .option("--live", "also make one real call per provider (costs a little)")
  .action(async (opts: { json?: boolean; all?: boolean; since?: string; live?: boolean }) => {
    if (opts.since !== undefined && !VERSION_PATTERN.test(opts.since)) {
      process.stderr.write(`--since takes a version such as 0.63.0, got "${opts.since}"\n`);
      process.exitCode = DOCTOR_EXIT.failed;
      return;
    }
    const ctx = buildDoctorContext({
      all: opts.all ?? false,
      since: opts.since,
      live: opts.live ?? false,
    });
    const report = await runChecks(ctx, DOCTOR_CHECK_GROUPS);
    process.stdout.write(`${opts.json ? renderJson(report) : renderText(report)}\n`);
    process.exitCode = exitStatusFor(report);
  });

try {
  await program.parseAsync(process.argv);
} catch (err) {
  // Doctor itself failed, not the agent it was checking.
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`sycamore doctor couldn't run: ${message}\n`);
  process.exitCode = DOCTOR_EXIT.failed;
}
