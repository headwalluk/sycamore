import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EncryptedFileBackend } from "../src/secrets/encrypted-file-backend.js";

describe("EncryptedFileBackend", () => {
  let rootDir: string;
  let filePath: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "sycamore-secrets-"));
    filePath = join(rootDir, "secrets.enc");
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  // ── Construction ────────────────────────────────────────────────

  it("refuses to construct without a passphrase", () => {
    expect(() => new EncryptedFileBackend({ filePath, passphrase: "" })).toThrow(
      /passphrase is required/,
    );
  });

  // ── First-use (no file yet) ─────────────────────────────────────

  it("returns empty list when the file does not yet exist", async () => {
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });
    expect(await backend.list()).toEqual([]);
    expect(existsSync(filePath)).toBe(false);
  });

  it("creates the file on first set with the correct permissions", async () => {
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });
    await backend.set("k", "v", "l");
    expect(existsSync(filePath)).toBe(true);
    const st = statSync(filePath);
    // Just the owner bits — mode 0600.
    expect(st.mode & 0o777).toBe(0o600);
  });

  it("writes a valid JSON envelope on first set", async () => {
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });
    await backend.set("k", "v", "l");
    const raw = await import("node:fs").then((fs) => fs.readFileSync(filePath, "utf-8"));
    const envelope = JSON.parse(raw) as Record<string, unknown>;
    expect(envelope.version).toBe(1);
    expect(envelope.kdf).toBe("scrypt");
    expect(typeof envelope.salt_b64).toBe("string");
    expect(typeof envelope.iv_b64).toBe("string");
    expect(typeof envelope.auth_tag_b64).toBe("string");
    expect(typeof envelope.ciphertext_b64).toBe("string");
  });

  // ── Round-trip across instances ─────────────────────────────────

  it("round-trips secrets through a fresh backend instance with the same passphrase", async () => {
    const write = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await write.set("alpha", "value-1", "alpha-label");
    await write.set("beta", "value-2", "beta-label");

    const read = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    const alpha = await read.get("alpha");
    const beta = await read.get("beta");
    expect(alpha).not.toBeNull();
    expect(alpha!.value).toBe("value-1");
    expect(alpha!.label).toBe("alpha-label");
    expect(beta!.value).toBe("value-2");
  });

  it("list() in a fresh instance strips values, preserves everything else", async () => {
    const write = new EncryptedFileBackend({ filePath, passphrase: "p" });
    await write.set("zulu", "zv", "zlabel");
    await write.set("alpha", "av", "alabel");

    const read = new EncryptedFileBackend({ filePath, passphrase: "p" });
    const listed = await read.list();
    expect(listed.map((entry) => entry.name)).toEqual(["alpha", "zulu"]);
    for (const entry of listed) {
      expect(entry).not.toHaveProperty("value");
      expect(entry.label).toBeDefined();
    }
  });

  // ── Passphrase mismatch ─────────────────────────────────────────

  it("throws a clear error when the passphrase is wrong", async () => {
    const write = new EncryptedFileBackend({ filePath, passphrase: "correct" });
    await write.set("k", "v", "l");

    const read = new EncryptedFileBackend({ filePath, passphrase: "wrong" });
    await expect(read.list()).rejects.toThrow(/passphrase does not match/i);
  });

  // ── File format errors ─────────────────────────────────────────

  it("throws a readable error when the file is not valid JSON", async () => {
    writeFileSync(filePath, "this is not json", { mode: 0o600 });
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });
    await expect(backend.list()).rejects.toThrow(/not valid JSON/);
  });

  it("throws when the envelope version is from the future", async () => {
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 99,
        kdf: "scrypt",
        salt_b64: "",
        iv_b64: "",
        auth_tag_b64: "",
        ciphertext_b64: "",
      }),
      { mode: 0o600 },
    );
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });
    await expect(backend.list()).rejects.toThrow(/version 99.*not supported/);
  });

  // ── Persistence semantics ───────────────────────────────────────

  it("preserves createdAt across write sessions, refreshes updatedAt", async () => {
    let tick = 0;
    const clock = () => `2026-04-22T12:00:0${tick++}.000Z`;

    const first = new EncryptedFileBackend({ filePath, passphrase: "p", now: clock });
    await first.set("k", "v1", "l");

    const second = new EncryptedFileBackend({ filePath, passphrase: "p", now: clock });
    await second.set("k", "v2", "l");

    const check = new EncryptedFileBackend({ filePath, passphrase: "p" });
    const entry = await check.get("k");
    expect(entry!.createdAt).toBe("2026-04-22T12:00:00.000Z");
    expect(entry!.updatedAt).toBe("2026-04-22T12:00:01.000Z");
    expect(entry!.value).toBe("v2");
  });

  it("delete persists across instances", async () => {
    const first = new EncryptedFileBackend({ filePath, passphrase: "p" });
    await first.set("k", "v", "l");
    expect(await first.delete("k")).toBe(true);

    const second = new EncryptedFileBackend({ filePath, passphrase: "p" });
    expect(await second.get("k")).toBeNull();
  });

  it("delete returns false for a name that was never stored", async () => {
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });
    expect(await backend.delete("never_set")).toBe(false);
    // File should not have been created — nothing to persist.
    expect(existsSync(filePath)).toBe(false);
  });

  // ── IV freshness ────────────────────────────────────────────────

  it("uses a fresh IV on every write (catastrophic if this ever regresses)", async () => {
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });

    await backend.set("k", "v1", "l");
    const firstEnvelope = JSON.parse(
      await import("node:fs").then((fs) => fs.readFileSync(filePath, "utf-8")),
    ) as { iv_b64: string; ciphertext_b64: string };

    await backend.set("k", "v2", "l");
    const secondEnvelope = JSON.parse(
      await import("node:fs").then((fs) => fs.readFileSync(filePath, "utf-8")),
    ) as { iv_b64: string; ciphertext_b64: string };

    // IV must change every write — GCM is catastrophically broken if
    // IVs are reused under the same key.
    expect(secondEnvelope.iv_b64).not.toBe(firstEnvelope.iv_b64);
    expect(secondEnvelope.ciphertext_b64).not.toBe(firstEnvelope.ciphertext_b64);
  });

  it("keeps the salt constant across writes (so the derived key caches cleanly)", async () => {
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });
    await backend.set("k", "v1", "l");
    const firstSalt = (
      JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(filePath, "utf-8"))) as {
        salt_b64: string;
      }
    ).salt_b64;

    await backend.set("k", "v2", "l");
    const secondSalt = (
      JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(filePath, "utf-8"))) as {
        salt_b64: string;
      }
    ).salt_b64;

    expect(secondSalt).toBe(firstSalt);
  });

  // ── Atomic write ───────────────────────────────────────────────

  it("cleans up the temp file after a successful write", async () => {
    const backend = new EncryptedFileBackend({ filePath, passphrase: "p" });
    await backend.set("k", "v", "l");
    // No .tmp siblings left lying around.
    const fs = await import("node:fs");
    const entries = fs.readdirSync(rootDir);
    expect(entries.filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
  });

  // ── Cross-instance change detection ─────────────────────────────

  it("picks up external writes without being reconstructed", async () => {
    // Simulates the real-world bug: the daemon is already running
    // (instance A) when the admin CLI (instance B) mutates the
    // secrets file. Instance A's next read must reflect B's write
    // without requiring a process restart.
    const daemon = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await daemon.set("token", "v1", "label-v1");
    expect((await daemon.get("token"))!.value).toBe("v1");

    const cli = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await cli.set("token", "v2", "label-v2");

    // Force mtime forward so the stat-based invalidation fires even
    // on filesystems where two back-to-back writes can share a
    // millisecond.
    const future = Date.now() / 1000 + 2;
    utimesSync(filePath, future, future);

    const after = await daemon.get("token");
    expect(after!.value).toBe("v2");
    expect(after!.label).toBe("label-v2");
  });

  it("picks up a newly-added secret from another instance", async () => {
    const daemon = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await daemon.set("first", "a", "l");
    expect((await daemon.list()).map((entry) => entry.name)).toEqual(["first"]);

    const cli = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await cli.set("second", "b", "l");

    const future = Date.now() / 1000 + 2;
    utimesSync(filePath, future, future);

    const names = (await daemon.list()).map((entry) => entry.name);
    expect(names).toEqual(["first", "second"]);
    expect((await daemon.get("second"))!.value).toBe("b");
  });

  it("picks up external deletes too", async () => {
    const daemon = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await daemon.set("goner", "v", "l");
    expect(await daemon.get("goner")).not.toBeNull();

    const cli = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    expect(await cli.delete("goner")).toBe(true);

    const future = Date.now() / 1000 + 2;
    utimesSync(filePath, future, future);

    expect(await daemon.get("goner")).toBeNull();
  });

  it("stops serving secrets when the file is moved away, and serves them again when it's back", async () => {
    const daemon = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await daemon.set("wp_pass", "v", "l");
    expect(await daemon.get("wp_pass")).not.toBeNull();

    renameSync(filePath, `${filePath}.aside`);
    expect(await daemon.get("wp_pass")).toBeNull();
    expect(await daemon.list()).toEqual([]);

    renameSync(`${filePath}.aside`, filePath);
    expect((await daemon.get("wp_pass"))?.value).toBe("v");
  });

  it("setMany stores every secret in one write, or none when the write fails", async () => {
    const backend = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await backend.set("wp_user", "old", "User");
    const pair = [
      { name: "wp_user", value: "new", label: "User" },
      { name: "wp_pass", value: "new-pass", label: "Password" },
    ];

    // A folder where the temp file goes makes the write fail.
    const tempPath = `${filePath}.${process.pid}.tmp`;
    mkdirSync(tempPath);
    await expect(backend.setMany(pair)).rejects.toThrow();
    expect((await backend.get("wp_user"))?.value).toBe("old");
    expect(await backend.get("wp_pass")).toBeNull();

    rmdirSync(tempPath);
    await backend.setMany(pair);
    const reader = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    expect((await reader.get("wp_user"))?.value).toBe("new");
    expect((await reader.get("wp_pass"))?.value).toBe("new-pass");
  });

  // ── Isolation across passphrases ────────────────────────────────

  it("different passphrases produce different decryption results (sanity check)", async () => {
    const first = new EncryptedFileBackend({ filePath, passphrase: "p1" });
    await first.set("k", "v", "l");

    // Stored under passphrase 'p1'. A different instance with 'p2'
    // should be unable to decrypt.
    const second = new EncryptedFileBackend({ filePath, passphrase: "p2" });
    await expect(second.get("k")).rejects.toThrow();
  });

  // ── Concurrent writers ─────────────────────────────────────────

  it("keeps both of two concurrent writers' changes (CLI and daemon at once)", async () => {
    const first = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    const second = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await first.set("seed_key", "seed", "seed");
    await second.list(); // Both now hold the seeded store in memory.

    await Promise.all([
      first.set("first_key", "one", "first"),
      second.set("second_key", "two", "second"),
    ]);

    const fresh = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    const names = (await fresh.list()).map((entry) => entry.name);
    expect(names).toEqual(["first_key", "second_key", "seed_key"]);
  });

  it("keeps a change another writer made between this writer's load and its delete", async () => {
    const cli = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    const daemon = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    await cli.set("old_key", "x", "old");
    await daemon.list();
    await cli.set("new_key", "y", "new");

    await daemon.delete("old_key");

    const fresh = new EncryptedFileBackend({ filePath, passphrase: "shared" });
    expect((await fresh.list()).map((entry) => entry.name)).toEqual(["new_key"]);
    expect(existsSync(`${filePath}.lock`)).toBe(false);
  });
});
