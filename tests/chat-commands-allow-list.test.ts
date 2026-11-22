import { describe, it, expect } from "vitest";
import {
  allowedIntentKinds,
  helpCommandsFor,
  isIntentAllowed,
} from "../src/chat/commands/allow-list.js";
import type { Intent } from "../src/chat/commands/types.js";

describe("allowedIntentKinds", () => {
  it("CLI exposes the full vocabulary", () => {
    const cli = allowedIntentKinds("cli");
    for (const kind of [
      "info",
      "new",
      "park",
      "dream",
      "models",
      "show_model",
      "set_model",
      "rename",
      "capture",
      "quit",
      "help",
    ] as const) {
      expect(cli).toContain(kind);
    }
  });
});

describe("isIntentAllowed", () => {
  it("CLI allows every executable intent", () => {
    const intents: Intent[] = [
      { kind: "info" },
      { kind: "new" },
      { kind: "dream" },
      { kind: "capture", action: "status" },
      { kind: "quit" },
    ];
    for (const intent of intents) {
      expect(isIntentAllowed(intent, "cli")).toBe(true);
    }
  });

  it("unknown and invalid intents pass the gate", () => {
    expect(isIntentAllowed({ kind: "unknown", cmd: "foo" }, "cli")).toBe(true);
    expect(isIntentAllowed({ kind: "invalid", cmd: "capture", reason: "x" }, "cli")).toBe(true);
  });
});

describe("helpCommandsFor", () => {
  it("CLI help lists every CLI verb with collapsed /model entry", () => {
    const commands = helpCommandsFor("cli");
    const names = commands.map((c) => c.name);
    expect(names).toContain("info");
    expect(names).toContain("new");
    expect(names).toContain("dream");
    expect(names).toContain("capture");
    expect(names).toContain("quit");
    // /model entry appears once and covers both show + set.
    expect(names.filter((n) => n === "model")).toHaveLength(1);
    const modelEntry = commands.find((c) => c.name === "model")!;
    expect(modelEntry.usage).toMatch(/\[alias-or-provider\/model\]/);
  });
});
