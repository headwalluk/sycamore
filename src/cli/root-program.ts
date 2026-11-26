/**
 * The admin CLI's top-level `sycamore` command, before any subcommands are
 * registered. Kept apart from `index.ts` (which opens the database on
 * import) so tests can build the same root and parse against it.
 */

import { Command } from "commander";
import { PROJECT } from "../constants.js";

/**
 * Subcommands that `bin/sycamore` hands to their own config-free entry
 * (`init-entry.ts`, `doctor-entry.ts`, `provider-entry.ts`) before this
 * program loads. Each entry takes its description from here, and the root
 * program lists them under the same words, so `sycamore --help` shows
 * every command an operator can run.
 */
export const SLIM_ENTRY_COMMANDS = {
  init: "Provision ~/.sycamore/ for first run (idempotent).",
  doctor: "Check this agent's config and setup, and say how to fix what's wrong. Changes nothing.",
  provider: "Set up model providers",
} as const;

/**
 * List the slim-entry commands in the root help. They're never run from
 * here: `bin/sycamore` routes them to their own entries, so reaching one of
 * these actions means the CLI was started some other way.
 */
function addSlimEntryListings(program: Command): void {
  for (const [name, description] of Object.entries(SLIM_ENTRY_COMMANDS)) {
    program
      .command(name)
      .description(description)
      .helpOption(false)
      .allowUnknownOption()
      .allowExcessArguments()
      .addHelpText("after", `\nRun \`sycamore ${name} --help\` for its options.`)
      .action(() => {
        throw new Error(`\`sycamore ${name}\` runs through bin/sycamore, not the full CLI entry`);
      });
  }
}

export interface RootProgramOptions {
  /**
   * Called before a command runs with `--json`, so the caller can keep
   * stdout for the JSON (the CLI moves log output to stderr).
   */
  onJsonOutput?: () => void;
}

export function createRootProgram(options: RootProgramOptions = {}): Command {
  const program = new Command()
    .name("sycamore")
    .description("Sycamore admin CLI — manage your agent")
    .version(PROJECT.VERSION)
    // Top-level options count only before the subcommand, so a subcommand
    // can have its own `--version` (`components publish --version 1.2.0`)
    // without the top-level flag printing Sycamore's version and exiting.
    .enablePositionalOptions();
  const onJsonOutput = options.onJsonOutput;
  if (onJsonOutput !== undefined) {
    program.hook("preAction", (unusedRoot: Command, actionCommand: Command) => {
      const isJsonOutput = actionCommand.opts().json === true;
      if (isJsonOutput) onJsonOutput();
    });
  }
  addSlimEntryListings(program);
  return program;
}
