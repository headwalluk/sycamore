/**
 * Wraps a secrets backend so the tool-result redactor holds the store's values: every secret read
 * or stored is added under its name, a deleted one is dropped, and `sync` brings the redactor in
 * line with the whole store. The daemon syncs at startup and before each batch of tool calls, so a
 * secret set with `sycamore secret set` while it runs is covered from the next tool call.
 */

import type { SecretRedactor } from "../lib/secret-redactor.js";
import type { SecretEntry, SecretInput, SecretListEntry, SecretsBackend } from "./backend.js";

export class RedactingSecretsBackend implements SecretsBackend {
  private readonly inner: SecretsBackend;
  private readonly redactor: SecretRedactor;
  /** Names added to the redactor from the store, so `sync` can drop deleted ones. */
  private readonly storeNames = new Set<string>();

  constructor(inner: SecretsBackend, redactor: SecretRedactor) {
    this.inner = inner;
    this.redactor = redactor;
  }

  /** Bring the redactor in line with the store. Returns how many secrets are long enough to redact. */
  async sync(): Promise<number> {
    const listed = await this.inner.list();
    const names = new Set(listed.map((entry) => entry.name));
    for (const name of this.storeNames) {
      if (!names.has(name)) {
        this.forget(name);
      }
    }
    let count = 0;
    for (const name of names) {
      const entry = await this.inner.get(name);
      const isRedacted = entry !== null && this.remember(entry);
      count += isRedacted ? 1 : 0;
    }
    return count;
  }

  /** Add a secret to the redactor. Returns false when it's too short to redact. */
  private remember(entry: SecretEntry): boolean {
    this.storeNames.add(entry.name);
    return this.redactor.add(entry.name, entry.value);
  }

  /** Drop a secret from the redactor. */
  private forget(name: string): void {
    this.redactor.remove(name);
    this.storeNames.delete(name);
  }

  async get(name: string): Promise<SecretEntry | null> {
    const entry = await this.inner.get(name);
    if (entry !== null) {
      this.remember(entry);
    }
    return entry;
  }

  async list(): Promise<SecretListEntry[]> {
    return this.inner.list();
  }

  async set(name: string, value: string, label: string): Promise<void> {
    await this.setMany([{ name, value, label }]);
  }

  async setMany(secrets: readonly SecretInput[]): Promise<void> {
    await this.inner.setMany(secrets);
    for (const { name, value } of secrets) {
      this.redactor.add(name, value);
      this.storeNames.add(name);
    }
  }

  async delete(name: string): Promise<boolean> {
    const deleted = await this.inner.delete(name);
    this.forget(name);
    return deleted;
  }
}
