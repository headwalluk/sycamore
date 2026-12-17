/**
 * Encrypted-file secrets backend (v1 default).
 *
 * Stores all secrets as a single AES-256-GCM-encrypted JSON blob.
 * The master key is derived from a passphrase via scrypt; the derived
 * key is cached in memory for the process lifetime so subsequent
 * operations don't re-run the KDF.
 *
 * File layout — JSON envelope, human-inspectable at the metadata
 * layer even when the payload is encrypted:
 *
 *   {
 *     "version": 1,
 *     "kdf": "scrypt",
 *     "salt_b64":   "<16 bytes base64>",
 *     "iv_b64":     "<12 bytes base64>",
 *     "auth_tag_b64": "<16 bytes base64>",
 *     "ciphertext_b64": "<encrypted JSON array>"
 *   }
 *
 * The passphrase has to travel with this file when an operator
 * restores it on another host.
 *
 * Concurrency: every change (set, delete) takes a lockfile next to the
 * store, reloads the store from disk while holding it, applies the change
 * and writes atomically (temp file + rename). So the admin CLI and the
 * daemon can both change secrets at once without either losing the
 * other's update. Reads stat the file first and reload when mtime has
 * advanced, so CLI writes are picked up by a running daemon without a
 * restart. The scrypt key is
 * still cached for the process lifetime as long as the file-scoped
 * salt hasn't changed (it won't, unless the file was replaced
 * wholesale).
 */

import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { log } from "../lib/log.js";
import { acquireProcessLock } from "../lib/process-lock.js";
import type { SecretEntry, SecretInput, SecretListEntry, SecretsBackend } from "./backend.js";
import { rethrowUnlessSyntaxError } from "../lib/expected-errors.js";

// ── Crypto parameters ────────────────────────────────────────────

const ENVELOPE_VERSION = 1;

/**
 * The lock around a change to the store. Changes are quick (one decrypt,
 * one encrypt), so a short wait covers any real contention; a holder that
 * died is reclaimed once it's gone (`process-lock` checks its PID).
 */
const STORE_LOCK = {
  WAIT_MS: 10_000,
  POLL_MS: 25,
  STALE_MS: 60_000,
} as const;
const CIPHER_ALGORITHM = "aes-256-gcm";
const KEY_LENGTH_BYTES = 32; // 256-bit key for AES-256.
const IV_LENGTH_BYTES = 12; // 96 bits — the GCM standard.
const SALT_LENGTH_BYTES = 16;
const AUTH_TAG_LENGTH_BYTES = 16;

// scrypt parameters. Node defaults (N=16384, r=8, p=1) are fine for a
// passphrase-protected file on a single-host agent. Room to tune
// later if we care about Pi-class throughput.
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1 } as const;

// File permissions — only the owner may read/write the secret store.
const SECRETS_FILE_MODE = 0o600;

// ── Envelope types ───────────────────────────────────────────────

interface FileEnvelope {
  version: number;
  kdf: "scrypt";
  salt_b64: string;
  iv_b64: string;
  auth_tag_b64: string;
  ciphertext_b64: string;
}

// ── Backend ──────────────────────────────────────────────────────

export interface EncryptedFileBackendOptions {
  /** Absolute path to the secrets file. Parent dir is created on first write. */
  filePath: string;
  /** Passphrase used to derive the master key. Empty is rejected. */
  passphrase: string;
  /** Test hook for deterministic timestamps. Defaults to Date.now(). */
  now?: () => string;
}

export class EncryptedFileBackend implements SecretsBackend {
  private readonly filePath: string;
  private readonly passphrase: string;
  private readonly now: () => string;

  private loaded = false;
  private cache: Map<string, SecretEntry> = new Map();
  /** File-scoped salt. Generated on first write, reused on subsequent writes. */
  private salt: Buffer | null = null;
  /** Derived key, cached for the process lifetime once salt is known. */
  private derivedKey: Buffer | null = null;
  /**
   * mtime (ms) of the file at the last successful load. Used to detect
   * external writes (e.g. the admin CLI mutating secrets while the
   * daemon is running) so we can reload on next access instead of
   * serving a stale cache.
   */
  private loadedMtimeMs: number | null = null;

  constructor(options: EncryptedFileBackendOptions) {
    if (!options.passphrase || options.passphrase.length === 0) {
      throw new Error("EncryptedFileBackend: passphrase is required and must be non-empty");
    }
    this.filePath = options.filePath;
    this.passphrase = options.passphrase;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async get(name: string): Promise<SecretEntry | null> {
    await this.ensureLoaded();
    return this.cache.get(name) ?? null;
  }

  async list(): Promise<SecretListEntry[]> {
    await this.ensureLoaded();
    return [...this.cache.values()]
      .map((entry) => {
        const { value: unusedValue, ...rest } = entry;
        return rest;
      })
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async set(name: string, value: string, label: string): Promise<void> {
    await this.setMany([{ name, value, label }]);
  }

  async setMany(secrets: readonly SecretInput[]): Promise<void> {
    await this.change(() => {
      const ts = this.now();
      for (const { name, value, label } of secrets) {
        const existing = this.cache.get(name);
        this.cache.set(name, {
          name,
          value,
          label,
          createdAt: existing?.createdAt ?? ts,
          updatedAt: ts,
        });
      }
      return secrets.length > 0;
    });
  }

  async delete(name: string): Promise<boolean> {
    return this.change(() => this.cache.delete(name));
  }

  /**
   * Apply `mutate` to the store under its lock: reload from disk once the
   * lock is held (another process may have written since our last load),
   * mutate, and write if `mutate` says something changed. Without the lock
   * two writers each loaded, changed and replaced the whole file, and the
   * first one's change was lost although both calls succeeded.
   */
  private async change(mutate: () => boolean): Promise<boolean> {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lockPath = `${this.filePath}.lock`;
    const release = await acquireProcessLock(lockPath, {
      holder: "secrets",
      waitMs: STORE_LOCK.WAIT_MS,
      pollMs: STORE_LOCK.POLL_MS,
      staleMs: STORE_LOCK.STALE_MS,
    });
    if (release === null) {
      throw new Error(
        `EncryptedFileBackend: another process has held ${lockPath} for over ` +
          `${STORE_LOCK.WAIT_MS / 1000}s; try again, or remove the lock if its holder is gone.`,
      );
    }
    try {
      this.loaded = false; // Force a reload: the mtime check can't be trusted across writers.
      await this.ensureLoaded();
      const isChanged = mutate();
      if (isChanged) this.persist();
      return isChanged;
    } catch (err) {
      // The cache may now hold a change that never reached disk. Drop it so
      // the next operation reloads what's really there.
      this.loaded = false;
      throw err;
    } finally {
      release();
    }
  }

  // ── Load / persist ─────────────────────────────────────────────

  private async ensureLoaded(): Promise<void> {
    // Stat before every op so external writes (admin CLI while the
    // daemon is running) are noticed without a restart. `mtimeMs` has
    // millisecond resolution on every filesystem we support. Only a
    // missing file gives undefined; any other failure throws.
    const fileStats = statSync(this.filePath, { throwIfNoEntry: false });
    if (fileStats === undefined) {
      // No file: the first run, or the operator has moved the store away
      // to cut off access, so drop anything read from it earlier. Salt and
      // key are generated on the next persist.
      if (this.loadedMtimeMs !== null) {
        log.warn("secrets: the encrypted store has gone; its secrets are no longer available", {
          path: this.filePath,
        });
      }
      this.cache = new Map();
      this.salt = null;
      this.derivedKey = null;
      this.loaded = true;
      this.loadedMtimeMs = null;
      return;
    }
    const currentMtimeMs = fileStats.mtimeMs;
    if (this.loaded && this.loadedMtimeMs === currentMtimeMs) return;

    const raw = readFileSync(this.filePath, "utf-8");
    let envelope: FileEnvelope;
    try {
      envelope = JSON.parse(raw) as FileEnvelope;
    } catch (err) {
      throw new Error(
        `EncryptedFileBackend: secrets file at ${this.filePath} is not valid JSON. ` +
          `It may be corrupted or truncated; restore from a backup or delete the file ` +
          `to start fresh. Underlying parse error: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    if (envelope.version !== ENVELOPE_VERSION) {
      throw new Error(
        `EncryptedFileBackend: secrets file envelope version ${envelope.version} is ` +
          `not supported (expected ${ENVELOPE_VERSION}). This file was written by a ` +
          `future version of Sycamore.`,
      );
    }
    if (envelope.kdf !== "scrypt") {
      throw new Error(`EncryptedFileBackend: unsupported KDF "${envelope.kdf}" in secrets file.`);
    }

    const salt = Buffer.from(envelope.salt_b64, "base64");
    const iv = Buffer.from(envelope.iv_b64, "base64");
    const authTag = Buffer.from(envelope.auth_tag_b64, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext_b64, "base64");

    // Reuse the cached derived key when the file-scoped salt hasn't
    // changed (the common case — salt is generated once per file). A
    // fresh scrypt call only happens when the file was rewritten with
    // a new salt, which means something unusual happened upstream.
    const key =
      this.derivedKey && this.salt && this.salt.equals(salt)
        ? this.derivedKey
        : deriveKey(this.passphrase, salt);
    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv(CIPHER_ALGORITHM, key, iv);
      decipher.setAuthTag(authTag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch (err) {
      throw new Error(
        `EncryptedFileBackend: decryption failed for ${this.filePath}. ` +
          `Most likely cause: [secrets] passphrase does not match the passphrase used ` +
          `when this file was written. Underlying error: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    let entries: SecretEntry[];
    try {
      entries = JSON.parse(plaintext.toString("utf-8")) as SecretEntry[];
    } catch (error) {
      // Deliberately no underlying message and no `cause`: JSON.parse errors
      // can quote the start of their input, which here is decrypted secrets.
      rethrowUnlessSyntaxError(error);
      // eslint-disable-next-line preserve-caught-error -- the cause would carry decrypted secrets
      throw new Error(
        `EncryptedFileBackend: decrypted payload is not valid JSON. The file may be ` +
          `corrupted; restore it from a backup.`,
      );
    }

    this.salt = salt;
    this.derivedKey = key;
    this.cache = new Map(entries.map((entry) => [entry.name, entry]));
    this.loaded = true;
    this.loadedMtimeMs = currentMtimeMs;

    log.debug("secrets: loaded encrypted store", {
      path: this.filePath,
      count: this.cache.size,
    });
  }

  private persist(): void {
    if (this.salt === null) {
      this.salt = randomBytes(SALT_LENGTH_BYTES);
    }
    if (this.derivedKey === null) {
      this.derivedKey = deriveKey(this.passphrase, this.salt);
    }

    const payload = Buffer.from(JSON.stringify([...this.cache.values()]), "utf-8");
    const iv = randomBytes(IV_LENGTH_BYTES);
    const cipher = createCipheriv(CIPHER_ALGORITHM, this.derivedKey, iv);
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    const authTag = cipher.getAuthTag();
    if (authTag.length !== AUTH_TAG_LENGTH_BYTES) {
      // Defensive — GCM always produces 16-byte tags, but fail loudly
      // if that ever changes in a Node update.
      throw new Error(
        `EncryptedFileBackend: unexpected GCM auth tag length ${authTag.length} (expected ${AUTH_TAG_LENGTH_BYTES})`,
      );
    }

    const envelope: FileEnvelope = {
      version: ENVELOPE_VERSION,
      kdf: "scrypt",
      salt_b64: this.salt.toString("base64"),
      iv_b64: iv.toString("base64"),
      auth_tag_b64: authTag.toString("base64"),
      ciphertext_b64: ciphertext.toString("base64"),
    };

    mkdirSync(dirname(this.filePath), { recursive: true });

    // Atomic write: stage to a temp file, rename into place. Crash mid-
    // write leaves the old file intact rather than a truncated mess.
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tempPath, JSON.stringify(envelope, null, 2), {
      encoding: "utf-8",
      mode: SECRETS_FILE_MODE,
    });
    renameSync(tempPath, this.filePath);

    // Record the mtime we just produced so the stat-on-next-op check
    // treats the cache as fresh and doesn't round-trip through
    // decrypt to re-read our own write.
    this.loadedMtimeMs = statSync(this.filePath).mtimeMs;

    log.debug("secrets: persisted encrypted store", {
      path: this.filePath,
      count: this.cache.size,
    });
  }
}

// ── KDF ──────────────────────────────────────────────────────────

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, KEY_LENGTH_BYTES, SCRYPT_OPTIONS);
}
