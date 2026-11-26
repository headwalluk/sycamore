/**
 * Config-free entry point for `sycamore init`.
 *
 * `init` is the FIRST thing an operator runs after installing
 * Sycamore — before `~/.sycamore/sycamore.toml` exists. The full CLI
 * (`src/cli/index.ts`) statically imports modules that pull
 * `src/config/index.ts`, which loads sycamore.toml at module init —
 * defeating the whole point of the command. This entry registers
 * only the init subcommand and avoids any config-touching imports.
 *
 * `bin/sycamore` dispatches to this entry when `argv[2] === "init"`.
 * Every other subcommand falls through to the full CLI in
 * `src/cli/index.ts`.
 *
 * Keep imports here narrow. Beyond `commander` + `constants`, it pulls
 * only `src/cli/commands/init.ts` and the shared command descriptions in
 * `root-program.ts` (which imports nothing else).
 */

import { Command } from "commander";
import { PROJECT } from "../constants.js";
import { SLIM_ENTRY_COMMANDS } from "./root-program.js";
import { runInit } from "./commands/init.js";

const program = new Command();

program.name("sycamore").description("Sycamore initialiser").version(PROJECT.VERSION);

program
  .command("init")
  .description(SLIM_ENTRY_COMMANDS.init)
  .option("-y, --yes", "skip interactive prompts (reserved for future use)")
  .option(
    "--rewrite-units",
    "replace installed systemd units that differ from what this install would write (keeps a copy)",
  )
  .action((opts: { yes?: boolean; rewriteUnits?: boolean }) => {
    const result = runInit({ yes: opts.yes ?? false, rewriteUnits: opts.rewriteUnits ?? false });
    const stream = result.exitCode === 0 ? process.stdout : process.stderr;
    for (const line of result.output) stream.write(`${line}\n`);
    process.exitCode = result.exitCode;
  });

await program.parseAsync(process.argv);
