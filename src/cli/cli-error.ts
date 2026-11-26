/** Exit status for a CLI command that couldn't do what was asked. */
export const CLI_EXIT_FAILED = 1;

/**
 * A failure the operator can act on, thrown from inside a CLI command. The entry point prints
 * only its message (no stack) to stderr and sets `process.exitCode`, so the command unwinds
 * through its `finally` blocks (locks released, databases closed) instead of exiting mid-way.
 */
export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number = CLI_EXIT_FAILED) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

/** Prints a `CliError` and sets the exit status; rethrows anything else. */
export function reportCliError(error: unknown): void {
  if (!(error instanceof CliError)) {
    throw error;
  }
  process.stderr.write(`${error.message}\n`);
  process.exitCode = error.exitCode;
}
