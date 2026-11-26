/**
 * Config-free entry point for `sycamore provider`.
 *
 * `provider set-key` is how a scripted install puts the first API key into
 * `sycamore.toml`, straight after `sycamore init`, so it can't depend on the
 * config loading: the full CLI (`src/cli/index.ts`) loads it and opens the
 * database before any command runs. Like init and doctor, this entry
 * imports nothing that reaches `src/config/index.ts` or the logger.
 *
 * `bin/sycamore` dispatches here when `argv[2] === "provider"`.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { PROJECT } from "../constants.js";
import { SLIM_ENTRY_COMMANDS } from "./root-program.js";
import { KEYED_PROVIDERS, SET_KEY_OUTCOME, setProviderKey } from "./commands/provider-key.js";

const STDIN_FD = 0;
const EXIT_FAILED = 1;

/** Read the key from the file, or from stdin when no file is given. */
function readKeyInput(fromFile: string | undefined): string {
  if (fromFile !== undefined) {
    try {
      return readFileSync(fromFile, "utf-8");
    } catch (err) {
      throw new Error(`can't read ${fromFile}: ${(err as NodeJS.ErrnoException).code ?? "error"}`, {
        cause: err,
      });
    }
  }
  if (process.stdin.isTTY) {
    throw new Error(
      "pipe the key in on stdin, or pass --from-file <path>. It's never taken as an argument.",
    );
  }
  return readFileSync(STDIN_FD, "utf-8");
}

const program = new Command();
program.name("sycamore").description("Sycamore provider setup").version(PROJECT.VERSION);

const provider = program.command("provider").description(SLIM_ENTRY_COMMANDS.provider);

provider
  .command("set-key <provider>")
  .description(
    `Put a built-in provider's API key (${KEYED_PROVIDERS.join(", ")}) into sycamore.toml. ` +
      "Reads the key from --from-file or stdin, never an argument, and never prints it.",
  )
  .option("--from-file <path>", "read the key from this file (for example /run/secrets/<name>)")
  .option("--replace", "change a key that's already set")
  .action((name: string, opts: { fromFile?: string; replace?: boolean }) => {
    const tomlPath = join(homedir(), ".sycamore", "sycamore.toml");
    try {
      const outcome = setProviderKey({
        tomlPath,
        provider: name,
        keyInput: readKeyInput(opts.fromFile),
        replace: opts.replace ?? false,
      });
      const verb = outcome === SET_KEY_OUTCOME.replaced ? "Replaced" : "Set";
      process.stdout.write(`${verb} the ${name} API key in ${tomlPath}.\n`);
      process.stdout.write("Restart the daemon to use it: systemctl --user restart sycamore\n");
    } catch (err) {
      process.stderr.write(`sycamore provider set-key: ${(err as Error).message}\n`);
      process.exitCode = EXIT_FAILED;
    }
  });

await program.parseAsync(process.argv);
