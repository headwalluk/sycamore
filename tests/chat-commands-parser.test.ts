import { describe, it, expect } from "vitest";
import { parseSlashCommand } from "../src/chat/commands/parser.js";

describe("parseSlashCommand — simple verbs", () => {
  it.each([
    ["/info", "info"],
    ["/new", "new"],
    ["/park", "park"],
    ["/dream", "dream"],
    ["/models", "models"],
    ["/help", "help"],
  ] as const)("parses %s → kind=%s", (input, kind) => {
    expect(parseSlashCommand(input).kind).toBe(kind);
  });
});

describe("parseSlashCommand — quit aliases", () => {
  it.each(["/quit", "/exit", "/q"])("treats %s as quit", (input) => {
    expect(parseSlashCommand(input).kind).toBe("quit");
  });
});

describe("parseSlashCommand — /model", () => {
  it("bare /model → show_model", () => {
    expect(parseSlashCommand("/model").kind).toBe("show_model");
  });

  it("/model <alias> → set_model with the alias", () => {
    const intent = parseSlashCommand("/model fast");
    expect(intent.kind).toBe("set_model");
    if (intent.kind === "set_model") {
      expect(intent.model).toBe("fast");
    }
  });

  it("preserves a provider/model form with slashes", () => {
    const intent = parseSlashCommand("/model anthropic/claude-sonnet-4-6");
    expect(intent.kind).toBe("set_model");
    if (intent.kind === "set_model") {
      expect(intent.model).toBe("anthropic/claude-sonnet-4-6");
    }
  });

  it("preserves argument casing (aliases may be case-sensitive downstream)", () => {
    const intent = parseSlashCommand("/model FastAlias");
    expect(intent.kind).toBe("set_model");
    if (intent.kind === "set_model") {
      expect(intent.model).toBe("FastAlias");
    }
  });
});

describe("parseSlashCommand — /rename", () => {
  it("bare /rename → rename with no title (auto-titler)", () => {
    const intent = parseSlashCommand("/rename");
    expect(intent.kind).toBe("rename");
    if (intent.kind === "rename") {
      expect(intent.title).toBeUndefined();
    }
  });

  it("/rename <words> joins args with a single space", () => {
    const intent = parseSlashCommand("/rename   My   Project   plan");
    expect(intent.kind).toBe("rename");
    if (intent.kind === "rename") {
      expect(intent.title).toBe("My Project plan");
    }
  });
});

describe("parseSlashCommand — /capture", () => {
  it("bare /capture defaults to status", () => {
    const intent = parseSlashCommand("/capture");
    expect(intent.kind).toBe("capture");
    if (intent.kind === "capture") {
      expect(intent.action).toBe("status");
    }
  });

  it.each(["on", "off", "flush", "status"] as const)("accepts /capture %s", (action) => {
    const intent = parseSlashCommand(`/capture ${action}`);
    expect(intent.kind).toBe("capture");
    if (intent.kind === "capture") {
      expect(intent.action).toBe(action);
    }
  });

  it("rejects unknown capture action as invalid with usage hint", () => {
    const intent = parseSlashCommand("/capture banana");
    expect(intent.kind).toBe("invalid");
    if (intent.kind === "invalid") {
      expect(intent.cmd).toBe("capture");
      expect(intent.reason).toMatch(/on\|off\|flush\|status/);
    }
  });
});

describe("parseSlashCommand — error paths", () => {
  it("non-slash input → invalid with specific reason", () => {
    const intent = parseSlashCommand("hello world");
    expect(intent.kind).toBe("invalid");
    if (intent.kind === "invalid") {
      expect(intent.reason).toContain("Not a slash command");
    }
  });

  it("just '/' → invalid", () => {
    const intent = parseSlashCommand("/");
    expect(intent.kind).toBe("invalid");
    if (intent.kind === "invalid") {
      expect(intent.reason).toContain("Empty");
    }
  });

  it("unknown verb → unknown with case-folded cmd", () => {
    const intent = parseSlashCommand("/FooBar");
    expect(intent.kind).toBe("unknown");
    if (intent.kind === "unknown") {
      expect(intent.cmd).toBe("foobar");
    }
  });

  it("tolerates extra leading/trailing whitespace", () => {
    expect(parseSlashCommand("   /info   ").kind).toBe("info");
  });

  it("tolerates verb case", () => {
    expect(parseSlashCommand("/INFO").kind).toBe("info");
    expect(parseSlashCommand("/Info").kind).toBe("info");
  });
});
