/**
 * M20.8: end-to-end smoke test for the secrets subsystem.
 *
 * Exercises the full operator-path with a real encrypted-file
 * backend on disk:
 *
 *   1. Operator sets a secret (simulates `sycamore secret set`).
 *   2. A fresh daemon process starts, loads the backend, validates
 *      the passphrase (simulates startup liveness probe from M20.3).
 *   3. `secret_get` reports the secret without its value (simulates LLM call).
 *   4. `shell_exec` tool injects the secret as an env var and runs
 *      a command that reads it (simulates an LLM-driven
 *      `shell_exec` with `secrets` mapping).
 *   5. The secret survives a "restart" — new backend instance with
 *      the same passphrase sees the same value.
 *
 * If this test ever regresses, the full operator workflow has
 * broken and we should panic before shipping. Every other test in
 * the milestone is targeted at one component; this is the "does
 * the whole thing still work together?" gate.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EncryptedFileBackend } from "../src/secrets/encrypted-file-backend.js";
import { initSecretsBackend } from "../src/secrets/init.js";
import { createSecretTools } from "../src/tools/secrets/index.js";
import { createShellExecTool } from "../src/tools/shell-exec/tool.js";
import type { ToolContext } from "../src/tools/types.js";

const PASSPHRASE = "end-to-end-test-passphrase";
const CONV_CTX: ToolContext = { env: "development", flow: "conversation" };

describe("secrets end-to-end (M20 smoke)", () => {
  let dataDir: string;
  let filePath: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "sycamore-secrets-e2e-"));
    filePath = join(dataDir, "secrets.enc");
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("roundtrips operator-set → daemon-start → tool-get → shell-inject → restart", async () => {
    // ── 1. Operator-side: store a secret ────────────────────────
    // (Same thing `sycamore secret set vulnz_password --value hunter2 …` does.)
    const operatorBackend = new EncryptedFileBackend({ filePath, passphrase: PASSPHRASE });
    await operatorBackend.set("vulnz_password", "hunter2", "vulnz.net Application Password");

    // ── 2. Daemon-side: startup, including liveness probe ──────
    const { backend: daemonBackend, status: daemonStatus } = await initSecretsBackend({
      tomlSecrets: { backend: "encrypted-file" },
      passphrase: PASSPHRASE,
      dataDir,
    });
    expect(daemonBackend).not.toBeNull();
    expect(daemonStatus.state).toBe("ready");

    // ── 3. LLM checks the secret via secret_get: metadata, never the value ──
    const [getTool] = createSecretTools(daemonBackend!);
    const getResult = await getTool.handler({ name: "vulnz_password" }, CONV_CTX);
    expect(getResult.success).toBe(true);
    expect(JSON.stringify(getResult)).not.toContain("hunter2");
    expect(getResult.content.label).toBe("vulnz.net Application Password");

    // ── 4. LLM uses the secret via shell_exec env-var injection ─
    const shellTool = createShellExecTool({ secretsBackend: daemonBackend! });
    const shellResult = await shellTool.handler(
      {
        command: 'echo "using WP_PASSWORD=$WP_PASSWORD to authenticate"',
        secrets: { WP_PASSWORD: "vulnz_password" },
      },
      CONV_CTX,
    );
    expect(shellResult.success).toBe(true);
    expect(shellResult.content.stdout).toContain("using WP_PASSWORD=hunter2 to authenticate");

    // ── 5. Restart: fresh backend instance sees the same value ──
    const afterRestart = new EncryptedFileBackend({ filePath, passphrase: PASSPHRASE });
    const recovered = await afterRestart.get("vulnz_password");
    expect(recovered).not.toBeNull();
    expect(recovered!.value).toBe("hunter2");
    expect(recovered!.label).toBe("vulnz.net Application Password");
  });

  it("refuses to start up with a wrong passphrase — loud failure, not silent degradation", async () => {
    // Seed with the correct passphrase.
    const seeder = new EncryptedFileBackend({ filePath, passphrase: PASSPHRASE });
    await seeder.set("k", "v", "l");

    // Daemon startup with wrong passphrase → liveness probe fails
    // → initSecretsBackend throws. This is the "loud failure at
    // startup" posture from M20.3.
    await expect(
      initSecretsBackend({
        tomlSecrets: { backend: "encrypted-file" },
        passphrase: "wrong-passphrase",
        dataDir,
      }),
    ).rejects.toThrow(/unusable/);
  });

  it("leaves the LLM unable to see secret tools when the backend is absent", async () => {
    // Operator hasn't configured secrets. initSecretsBackend returns null.
    const { backend, status } = await initSecretsBackend({
      tomlSecrets: {},
      passphrase: undefined,
      dataDir,
    });
    expect(backend).toBeNull();
    expect(status.state).toBe("not-configured");

    // shell_exec requesting injection in this state fails cleanly —
    // the tool itself exists (it's always registered), but secrets
    // injection is gated to configured deployments only.
    const shellTool = createShellExecTool(); // no backend
    const shellResult = await shellTool.handler(
      {
        command: "echo hello",
        secrets: { WP_PASSWORD: "vulnz_password" },
      },
      CONV_CTX,
    );
    expect(shellResult.success).toBe(false);
    expect(shellResult.error?.code).toBe("secrets_not_configured");
  });

  it("the whole path tolerates a secret that's set, used, updated, and re-used", async () => {
    // Day 1: operator stores a secret, LLM uses it.
    const day1Backend = new EncryptedFileBackend({ filePath, passphrase: PASSPHRASE });
    await day1Backend.set("api_key", "KEY_V1", "service X API key");

    const { backend: daemon1 } = await initSecretsBackend({
      tomlSecrets: { backend: "encrypted-file" },
      passphrase: PASSPHRASE,
      dataDir,
    });
    const tool1 = createShellExecTool({ secretsBackend: daemon1! });
    const r1 = await tool1.handler({ command: "echo $X", secrets: { X: "api_key" } }, CONV_CTX);
    expect(r1.content.stdout.trim()).toBe("KEY_V1");

    // Day 2: operator rotates the key via CLI (we simulate by writing
    // through a fresh backend instance, since the admin CLI bypasses
    // tool dispatch and talks to the backend directly).
    const rotator = new EncryptedFileBackend({ filePath, passphrase: PASSPHRASE });
    await rotator.set("api_key", "KEY_V2", "service X API key (rotated)");

    // Day 2 daemon: fresh start picks up the new value.
    const { backend: daemon2 } = await initSecretsBackend({
      tomlSecrets: { backend: "encrypted-file" },
      passphrase: PASSPHRASE,
      dataDir,
    });
    const tool2 = createShellExecTool({ secretsBackend: daemon2! });
    const r2 = await tool2.handler({ command: "echo $X", secrets: { X: "api_key" } }, CONV_CTX);
    expect(r2.content.stdout.trim()).toBe("KEY_V2");
  });
});
