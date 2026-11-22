import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSecretsBackend } from "../src/secrets/init.js";
import { EncryptedFileBackend } from "../src/secrets/encrypted-file-backend.js";
import { log } from "../src/lib/log.js";

describe("initSecretsBackend", () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "sycamore-init-secrets-"));
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  // ── Unconfigured (silent) ──────────────────────────────────────

  it("returns backend:null + status:not-configured when neither TOML nor passphrase are set", async () => {
    const result = await initSecretsBackend({
      tomlSecrets: {},
      passphrase: undefined,
      dataDir,
    });
    expect(result.backend).toBeNull();
    expect(result.status).toEqual({ state: "not-configured" });
  });

  // ── Half-configured (warn + null) ─────────────────────────────

  it("returns backend:null + status:incomplete when [secrets] is set but passphrase is missing", async () => {
    const result = await initSecretsBackend({
      tomlSecrets: { backend: "encrypted-file" },
      passphrase: undefined,
      dataDir,
    });
    expect(result.backend).toBeNull();
    expect(result.status).toEqual({ state: "incomplete" });
  });

  // ── Fully configured, no existing file ─────────────────────────

  it("instantiates an EncryptedFileBackend when passphrase is set + no file exists yet", async () => {
    const result = await initSecretsBackend({
      tomlSecrets: { backend: "encrypted-file" },
      passphrase: "test-pass",
      dataDir,
    });
    expect(result.backend).toBeInstanceOf(EncryptedFileBackend);
    expect(result.status.state).toBe("ready");
    expect(result.status.path).toBe(join(dataDir, "secrets.enc"));
    expect(await result.backend!.list()).toEqual([]);
  });

  it("logs nothing on stdout when ready, so `sycamore secret get` prints only the value", async () => {
    const info = vi.spyOn(log, "info");
    const debug = vi.spyOn(log, "debug");
    try {
      const result = await initSecretsBackend({
        tomlSecrets: { backend: "encrypted-file" },
        passphrase: "test-pass",
        dataDir,
      });
      expect(result.status.state).toBe("ready");
      expect(info).not.toHaveBeenCalled();
      expect(debug).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("works with just a passphrase and no explicit [secrets] block (default backend)", async () => {
    const result = await initSecretsBackend({
      tomlSecrets: {},
      passphrase: "test-pass",
      dataDir,
    });
    // Silent-default rule: no explicit TOML + no passphrase → null.
    // But passphrase set with no TOML means the operator has opted in
    // via the env; default backend kicks in.
    expect(result.backend).toBeInstanceOf(EncryptedFileBackend);
    expect(result.status.state).toBe("ready");
  });

  it("uses the configured file path override when [secrets].file is set", async () => {
    const customPath = join(dataDir, "custom-secrets.enc");
    const result = await initSecretsBackend({
      tomlSecrets: { backend: "encrypted-file", file: customPath },
      passphrase: "test-pass",
      dataDir,
    });
    expect(result.status.path).toBe(customPath);
    await result.backend!.set("k", "v", "l");
    expect(existsSync(customPath)).toBe(true);
  });

  it("falls back to <dataDir>/secrets.enc when no file override is set", async () => {
    const result = await initSecretsBackend({
      tomlSecrets: { backend: "encrypted-file" },
      passphrase: "test-pass",
      dataDir,
    });
    await result.backend!.set("k", "v", "l");
    expect(existsSync(join(dataDir, "secrets.enc"))).toBe(true);
  });

  // ── Liveness probe: loud failure when configured-but-broken ───

  it("throws when passphrase is set but can't decrypt an existing file", async () => {
    // Pre-populate a file under a different passphrase.
    const filePath = join(dataDir, "secrets.enc");
    const seeder = new EncryptedFileBackend({ filePath, passphrase: "correct" });
    await seeder.set("k", "v", "l");

    await expect(
      initSecretsBackend({
        tomlSecrets: { backend: "encrypted-file" },
        passphrase: "wrong",
        dataDir,
      }),
    ).rejects.toThrow(/unusable/);
  });

  it("throws when the file is corrupted", async () => {
    const filePath = join(dataDir, "secrets.enc");
    writeFileSync(filePath, "not json", { mode: 0o600 });

    await expect(
      initSecretsBackend({
        tomlSecrets: { backend: "encrypted-file" },
        passphrase: "test-pass",
        dataDir,
      }),
    ).rejects.toThrow(/unusable/);
  });

  // ── Unsupported backend name ──────────────────────────────────

  it("throws for an unsupported backend name", async () => {
    await expect(
      initSecretsBackend({
        tomlSecrets: { backend: "vault" },
        passphrase: "test-pass",
        dataDir,
      }),
    ).rejects.toThrow(/backend "vault" is not supported/);
  });
});
