import { afterEach, describe, expect, it, vi } from "vitest";
import { CLI_EXIT_FAILED, CliError, reportCliError } from "../src/cli/cli-error.js";

describe("reportCliError", () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("prints a CliError's message to stderr and sets the failing exit code", () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });

    reportCliError(new CliError('No catalog "nosuch".'));

    expect(writes).toEqual(['No catalog "nosuch".\n']);
    expect(process.exitCode).toBe(CLI_EXIT_FAILED);
  });

  it("uses the exit code a CliError carries", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const customExitCode = 3;

    reportCliError(new CliError("not ready", customExitCode));

    expect(process.exitCode).toBe(customExitCode);
  });

  it("rethrows any other error untouched, so its stack still shows", () => {
    const unexpected = new Error("database exploded");

    expect(() => reportCliError(unexpected)).toThrow(unexpected);
    expect(process.exitCode).toBeUndefined();
  });
});
