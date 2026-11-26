import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellExecTool, createShellExecTool } from "../src/tools/shell-exec/tool.js";
import { InMemorySecretsBackend } from "../src/secrets/in-memory-backend.js";
import { RedactingSecretsBackend } from "../src/secrets/redacting-backend.js";
import { toolResultRedactor } from "../src/lib/secret-redactor.js";
import type { ToolContext } from "../src/tools/types.js";
import { rethrowUnlessErrno } from "../src/lib/expected-errors.js";

const ctx = { env: "development" as const, flow: "conversation" as const };

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    rethrowUnlessErrno(error, "ESRCH");
    return false;
  }
}

/** How long a killed process gets to disappear: reaping can lag under a full suite's load. */
const PROCESS_EXIT_WAIT_MS = 2000;
const PROCESS_POLL_MS = 25;

/**
 * Whether the process is still there once it's had time to go. A child
 * that was missed (`sleep 60`) is still alive at the end of the wait; one
 * that was killed can take a moment to be reaped on a busy machine.
 */
async function isAliveAfterWaiting(pid: number): Promise<boolean> {
  const deadline = Date.now() + PROCESS_EXIT_WAIT_MS;
  let isAlive = isProcessAlive(pid);
  while (isAlive && Date.now() <= deadline) {
    await new Promise((resolve) => setTimeout(resolve, PROCESS_POLL_MS));
    isAlive = isProcessAlive(pid);
  }
  return isAlive;
}

describe("shell_exec tool", () => {
  // ── Identity and metadata ───────────────────────────────────────

  it("has the correct name and category", () => {
    expect(shellExecTool.name).toBe("shell_exec");
    expect(shellExecTool.category).toBe("system");
  });

  it("is available in production (operator-enable is the consent gate) and not mcp_exposable", () => {
    // Pre-v0.31.0 this was `dev_only: true` as belt-and-braces while
    // shell_exec's safety surface was being built. Now that helpers,
    // secrets injection, and per-tool safety.md are in place, the
    // explicit `[tools] enabled` opt-in is the operator's consent and
    // the registry honours it in production.
    expect(shellExecTool.dev_only).toBe(false);
    expect(shellExecTool.mcp_exposable).toBe(false);
  });

  it("produces a valid canonical schema", () => {
    const schema = shellExecTool.toCanonicalSchema();
    expect(schema.name).toBe("shell_exec");
    expect(schema.input_schema).toHaveProperty("properties");
    expect(schema.input_schema).toHaveProperty("required");
  });

  // ── Execution: basic commands ───────────────────────────────────

  it("captures stdout from a simple echo", async () => {
    const result = await shellExecTool.handler({ command: 'echo "hello"' }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.stdout.trim()).toBe("hello");
    expect(result.content.stderr).toBe("");
    expect(result.content.exit_code).toBe(0);
  });

  it.each([Number.NaN, 0, -5])(
    "runs the command with the default timeout when timeout_seconds is %s",
    async (timeoutSeconds) => {
      const result = await shellExecTool.handler(
        { command: "sleep 0.2; echo finished", timeout_seconds: timeoutSeconds },
        ctx,
      );
      expect(result.success).toBe(true);
      expect(result.content.stdout.trim()).toBe("finished");
    },
  );

  it("captures stderr from a command that writes to stderr", async () => {
    const result = await shellExecTool.handler({ command: 'echo "oops" >&2' }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.stderr.trim()).toBe("oops");
    expect(result.content.exit_code).toBe(0);
  });

  it("reports non-zero exit codes as success: false", async () => {
    const result = await shellExecTool.handler({ command: "exit 42" }, ctx);
    expect(result.success).toBe(false);
    expect(result.content.exit_code).toBe(42);
    expect(result.error?.code).toBe("NON_ZERO_EXIT");
  });

  // ── Execution: shell features ───────────────────────────────────

  it("supports pipes", async () => {
    const result = await shellExecTool.handler({ command: 'echo "a b c" | wc -w' }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.stdout.trim()).toBe("3");
  });

  it("supports command substitution", async () => {
    const result = await shellExecTool.handler({ command: 'echo "result: $(echo 42)"' }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.stdout.trim()).toBe("result: 42");
  });

  it("supports && chaining", async () => {
    const result = await shellExecTool.handler({ command: 'echo "first" && echo "second"' }, ctx);
    expect(result.success).toBe(true);
    expect(result.content.stdout).toContain("first");
    expect(result.content.stdout).toContain("second");
  });

  // ── Execution: timeout ──────────────────────────────────────────

  it("times out a long-running command", async () => {
    const result = await shellExecTool.handler({ command: "sleep 60", timeout_seconds: 1 }, ctx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("TIMEOUT");
    expect(result.content.exit_code).toBe(124);
  });

  it("kills what the command started when it times out, not just bash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sycamore-shell-exec-orphan-"));
    const pidFile = join(dir, "pid");
    try {
      const result = await shellExecTool.handler(
        {
          command: `sleep 60 > /dev/null 2>&1 & echo $! > ${pidFile}; wait`,
          timeout_seconds: 1,
        },
        ctx,
      );
      expect(result.error?.code).toBe("TIMEOUT");

      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(await isAliveAfterWaiting(pid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns on time when a background child still holds the output open", async () => {
    const startedAt = Date.now();
    const result = await shellExecTool.handler(
      { command: "sleep 60 & wait", timeout_seconds: 1 },
      ctx,
    );
    expect(result.error?.code).toBe("TIMEOUT");
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  }, 20_000);

  it("kills a command that ignores SIGTERM once the grace period is up", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sycamore-shell-exec-stubborn-"));
    const pidFile = join(dir, "pid");
    try {
      const result = await shellExecTool.handler(
        {
          command: `trap '' TERM; sleep 60 > /dev/null 2>&1 & echo $! > ${pidFile}; wait`,
          timeout_seconds: 1,
        },
        ctx,
      );
      expect(result.error?.code).toBe("TIMEOUT");

      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await new Promise((resolve) => setTimeout(resolve, 3000));
      expect(await isAliveAfterWaiting(pid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("stops a command whose output runs past the buffer limit", async () => {
    const startedAt = Date.now();
    const result = await shellExecTool.handler(
      { command: "head -c 2000000 /dev/zero | tr '\\0' a; sleep 60", timeout_seconds: 30 },
      ctx,
    );
    expect(result.success).toBe(false);
    expect(result.content.stdout.length).toBeLessThanOrEqual(1024 * 1024);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  }, 20_000);

  // ── Execution: nonexistent command ──────────────────────────────

  it("handles a nonexistent command gracefully", async () => {
    const result = await shellExecTool.handler({ command: "this_command_does_not_exist_xyz" }, ctx);
    expect(result.success).toBe(false);
    expect(result.content.exit_code).not.toBe(0);
    expect(result.content.stderr).toBeTruthy();
  });
});

// ── M20.6: secrets env-var injection ────────────────────────────────

describe("createShellExecTool — secrets injection", () => {
  const injectionCtx: ToolContext = { env: "development", flow: "conversation" };

  it("rejects secrets injection when no backend is configured", async () => {
    const tool = createShellExecTool(); // no backend
    const result = await tool.handler(
      {
        command: "echo hello",
        secrets: { WP_PASSWORD: "vulnz_password" },
      },
      injectionCtx,
    );
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("secrets_not_configured");
  });

  it("injects a stored secret as the requested env var", async () => {
    const backend = new InMemorySecretsBackend();
    await backend.set("vulnz_password", "hunter2", "vulnz.net WP");

    const tool = createShellExecTool({ secretsBackend: backend });
    const result = await tool.handler(
      {
        command: 'echo "value=$WP_PASSWORD"',
        secrets: { WP_PASSWORD: "vulnz_password" },
      },
      injectionCtx,
    );
    expect(result.success).toBe(true);
    expect(result.content.stdout).toContain("value=hunter2");
  });

  it("injects multiple secrets into the same child env", async () => {
    const backend = new InMemorySecretsBackend();
    await backend.set("alpha", "av", "");
    await backend.set("beta", "bv", "");

    const tool = createShellExecTool({ secretsBackend: backend });
    const result = await tool.handler(
      {
        command: 'echo "a=$A b=$B"',
        secrets: { A: "alpha", B: "beta" },
      },
      injectionCtx,
    );
    expect(result.success).toBe(true);
    expect(result.content.stdout).toContain("a=av b=bv");
  });

  it("refuses to run when a named secret doesn't exist", async () => {
    const backend = new InMemorySecretsBackend();
    const tool = createShellExecTool({ secretsBackend: backend });
    const result = await tool.handler(
      {
        command: "echo never-runs",
        secrets: { WP_PASSWORD: "never_stored" },
      },
      injectionCtx,
    );
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("secret_not_found");
    expect(result.error?.message).toContain("never_stored");
    // Command did NOT run — stdout stays empty.
    expect(result.content.stdout).toBe("");
  });

  it("does not leak secret values into the command string", async () => {
    // The secret's value must never appear on argv or in the command
    // the child sees. Naive implementations might substitute the
    // value into the command string before spawning; this test pins
    // the behaviour that secret values only live in child env.
    const backend = new InMemorySecretsBackend();
    await backend.set("secret_value", "DO-NOT-LEAK-ME", "");

    const tool = createShellExecTool({ secretsBackend: backend });
    const result = await tool.handler(
      {
        command: 'echo "cmd: $0 $@"',
        secrets: { X: "secret_value" },
      },
      injectionCtx,
    );
    expect(result.content.stdout).not.toContain("DO-NOT-LEAK-ME");
  });

  it("passes through non-secret env vars from the parent process", async () => {
    const backend = new InMemorySecretsBackend();
    await backend.set("k", "v", "");
    const tool = createShellExecTool({ secretsBackend: backend });
    const result = await tool.handler(
      {
        command: "echo PATH is set: ${PATH:+yes}",
        secrets: { K: "k" },
      },
      injectionCtx,
    );
    expect(result.success).toBe(true);
    expect(result.content.stdout).toContain("PATH is set: yes");
  });

  it("works identically to the default when secrets field is absent", async () => {
    const backend = new InMemorySecretsBackend();
    const tool = createShellExecTool({ secretsBackend: backend });
    const result = await tool.handler({ command: "echo plain" }, injectionCtx);
    expect(result.success).toBe(true);
    expect(result.content.stdout.trim()).toBe("plain");
  });
});

describe("createShellExecTool — helper cwd injection", () => {
  const helperCtx: ToolContext = { env: "development", flow: "conversation" };

  // Use a real tmpdir as the helpers root so we can create / not-create
  // helper directories deterministically. Match the fixture pattern
  // from helpers-scan.test.ts.
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sycamore-shellexec-helpers-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("rejects helper field when no helpersRoot is wired", async () => {
    const tool = createShellExecTool();
    const result = await tool.handler({ command: "pwd", helper: "sync-docs" }, helperCtx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("helpers_not_configured");
  });

  it("rejects an invalid helper slug shape", async () => {
    const tool = createShellExecTool({ helpersRoot: rootDir });
    for (const bad of ["../etc", "a/b", "UPPER", "with space", "_leading", "."]) {
      const result = await tool.handler({ command: "pwd", helper: bad }, helperCtx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("invalid_helper_slug");
    }
  });

  it("rejects a helper slug that doesn't resolve to an existing directory", async () => {
    const tool = createShellExecTool({ helpersRoot: rootDir });
    const result = await tool.handler({ command: "pwd", helper: "missing-helper" }, helperCtx);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("helper_not_found");
  });

  it("runs the command with cwd set to the helper directory", async () => {
    mkdirSync(join(rootDir, "sync-docs"), { recursive: true });
    const tool = createShellExecTool({ helpersRoot: rootDir });
    const result = await tool.handler({ command: "pwd", helper: "sync-docs" }, helperCtx);
    expect(result.success).toBe(true);
    expect(result.content.stdout.trim()).toBe(join(rootDir, "sync-docs"));
  });

  it("can resolve a bundled script as a relative path from the helper directory", async () => {
    const helperDir = join(rootDir, "say-hello");
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(join(helperDir, "hello.sh"), '#!/bin/bash\necho "hi from $(basename $(pwd))"\n');
    chmodSync(join(helperDir, "hello.sh"), 0o755);

    const tool = createShellExecTool({ helpersRoot: rootDir });
    const result = await tool.handler({ command: "bash hello.sh", helper: "say-hello" }, helperCtx);
    expect(result.success).toBe(true);
    expect(result.content.stdout.trim()).toBe("hi from say-hello");
  });

  it("composes with secrets injection on the same call", async () => {
    const helperDir = join(rootDir, "echo-secret");
    mkdirSync(helperDir, { recursive: true });

    const backend = new InMemorySecretsBackend();
    await backend.set("test_token", "the-value", "Test token");
    const tool = createShellExecTool({ helpersRoot: rootDir, secretsBackend: backend });

    const result = await tool.handler(
      {
        command: 'echo "cwd=$(pwd) token=$TEST_TOKEN"',
        helper: "echo-secret",
        secrets: { TEST_TOKEN: "test_token" },
      },
      helperCtx,
    );
    expect(result.success).toBe(true);
    expect(result.content.stdout.trim()).toBe(`cwd=${helperDir} token=the-value`);
  });

  it("leaves cwd alone when helper field is absent", async () => {
    const tool = createShellExecTool({ helpersRoot: rootDir });
    const result = await tool.handler({ command: "pwd" }, helperCtx);
    expect(result.success).toBe(true);
    // Without helper set, we don't impose a cwd. Whatever the test
    // process's cwd is, that's where pwd reports.
    expect(result.content.stdout.trim()).toBe(process.cwd());
  });
});

// ── M33.9: stdout envelope adoption ─────────────────────────────────

describe("shell_exec — stdout envelope adoption", () => {
  const ctx: ToolContext = { env: "development", flow: "conversation" };

  it("does not set contentBlocks on plain text output", async () => {
    const result = await shellExecTool.handler({ command: 'echo "plain text"' }, ctx);
    expect(result.success).toBe(true);
    expect(result.contentBlocks).toBeUndefined();
  });

  it("adopts a well-formed envelope from a real helper subprocess", async () => {
    // Use printf to keep the JSON exactly as written — no shell
    // interpolation, no trailing newline ambiguity.
    const envelope = JSON.stringify({
      _sycamore_content: [
        { type: "text", text: "hello from helper" },
        { type: "image", media_type: "image/jpeg", data: "QkFTRTY0" },
      ],
    });
    const result = await shellExecTool.handler({ command: `printf '%s' '${envelope}'` }, ctx);
    expect(result.success).toBe(true);
    expect(result.contentBlocks).toEqual([
      { type: "text", text: "hello from helper" },
      { type: "image", media_type: "image/jpeg", data: "QkFTRTY0" },
    ]);
    // The raw stdout (the envelope JSON) is preserved verbatim on
    // ToolResult.content for auditability.
    expect(result.content.stdout).toBe(envelope);
  });

  it("falls back silently when the helper prints a malformed envelope", async () => {
    // Looks like an envelope but has an unknown block type — strict
    // validator rejects, helper still appears to succeed.
    const malformed = JSON.stringify({
      _sycamore_content: [{ type: "audio", data: "..." }],
    });
    const result = await shellExecTool.handler({ command: `printf '%s' '${malformed}'` }, ctx);
    expect(result.success).toBe(true);
    expect(result.contentBlocks).toBeUndefined();
    expect(result.content.stdout).toBe(malformed);
  });

  it("adopts the envelope even when the helper exits non-zero", async () => {
    // A helper might emit a valid envelope and still signal a soft
    // failure via exit code (e.g. produced an image but a follow-up
    // step failed). The blocks still ride through.
    const envelope = JSON.stringify({
      _sycamore_content: [{ type: "text", text: "partial result" }],
    });
    const result = await shellExecTool.handler(
      { command: `printf '%s' '${envelope}'; exit 3` },
      ctx,
    );
    expect(result.success).toBe(false);
    expect(result.content.exit_code).toBe(3);
    expect(result.error?.code).toBe("NON_ZERO_EXIT");
    expect(result.contentBlocks).toEqual([{ type: "text", text: "partial result" }]);
  });
});

// ── Known secrets are redacted, in the result and the buffer file ───

describe("createShellExecTool — redaction of known secrets", () => {
  it("keeps an injected secret out of both the returned output and the buffer file", async () => {
    const bufferDir = mkdtempSync(join(tmpdir(), "sycamore-shell-redact-"));
    const fakeSecret = "fake-wp-password-0123456789";
    const backend = new RedactingSecretsBackend(new InMemorySecretsBackend(), toolResultRedactor);
    await backend.set("redaction_test_password", fakeSecret, "");
    const tool = createShellExecTool({
      secretsBackend: backend,
      outputBuffer: { dir: bufferDir, maxInlineTokens: 1000, headLines: 2, tailLines: 1 },
    });

    try {
      const result = await tool.handler(
        {
          command: 'echo "value=$WP_PASSWORD"',
          secrets: { WP_PASSWORD: "redaction_test_password" },
        },
        ctx,
      );
      const placeholder = "[redacted secret: redaction_test_password]";
      const bufferFile = result.content.stdout_file;

      expect(result.content.stdout).toContain(`value=${placeholder}`);
      expect(result.content.stdout).not.toContain(fakeSecret);
      expect(bufferFile).toBeDefined();
      const onDisk = readFileSync(bufferFile as string, "utf8");
      expect(onDisk).toContain(placeholder);
      expect(onDisk).not.toContain(fakeSecret);
    } finally {
      toolResultRedactor.remove("redaction_test_password");
      rmSync(bufferDir, { recursive: true, force: true });
    }
  });
});
