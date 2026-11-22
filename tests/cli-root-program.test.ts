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
