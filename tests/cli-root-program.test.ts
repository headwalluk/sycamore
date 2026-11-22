import { describe, it, expect } from "vitest";
import { createRootProgram } from "../src/cli/root-program.js";
import { registerComponentsCommands } from "../src/cli/commands/components.js";

describe("the admin CLI's root program", () => {
  it("passes --version after `components publish` to publish, not to the top level", async () => {
    const program = createRootProgram().exitOverride();
    registerComponentsCommands(program);

    const publish = program.commands
      .find((command) => command.name() === "components")
      ?.commands.find((command) => command.name() === "publish");
    if (publish === undefined) throw new Error("expected a components publish command");

    let received: { dir: string; version?: string } | undefined;
    publish.action((dir: string, opts: { version?: string }) => {
      received = { dir, version: opts.version };
    });

    await program.parseAsync(["components", "publish", "./helper", "--version", "1.2.0"], {
      from: "user",
    });

    expect(received).toEqual({ dir: "./helper", version: "1.2.0" });
  });
});

describe("the admin CLI's root help", () => {
  it("lists init, doctor and provider, which bin/sycamore runs through their own entries", () => {
    const help = createRootProgram().helpInformation();

    expect(help).toMatch(/^\s+init\b.*first run/m);
    expect(help).toMatch(/^\s+doctor\b.*Check this agent/m);
    expect(help).toMatch(/^\s+provider\b.*model providers/m);
  });
});

describe("the admin CLI's --json handling", () => {
  function programWithCommand(onJsonOutput: () => void): {
    program: ReturnType<typeof createRootProgram>;
    ran: () => boolean;
  } {
    const program = createRootProgram({ onJsonOutput }).exitOverride();
    let hasRun = false;
    program
      .command("principal")
      .command("create")
      .option("--json", "print machine-readable JSON")
      .action(() => {
        hasRun = true;
      });
    return { program, ran: () => hasRun };
  }

  it("calls onJsonOutput before a command runs with --json", async () => {
    let calls = 0;
    const { program, ran } = programWithCommand(() => {
      calls += 1;
    });

    await program.parseAsync(["principal", "create", "--json"], { from: "user" });

    expect(calls).toBe(1);
    expect(ran()).toBe(true);
  });

  it("leaves output alone for a command run without --json", async () => {
    let calls = 0;
    const { program, ran } = programWithCommand(() => {
      calls += 1;
    });

    await program.parseAsync(["principal", "create"], { from: "user" });

    expect(calls).toBe(0);
    expect(ran()).toBe(true);
  });
});
