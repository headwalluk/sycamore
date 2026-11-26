/**
 * Wraps a secrets backend so the tool-result redactor always holds the values in use: every
 * secret read (a `shell_exec` injection) or stored is added under its name, and a deleted one is
 * dropped. `preload` adds the whole store at startup, for a value printed before it's next read.
 */

import type { SecretRedactor } from "../lib/secret-redactor.js";
import type { SecretEntry, SecretListEntry, SecretsBackend } from "./backend.js";

export class RedactingSecretsBackend implements SecretsBackend {
  private readonly inner: SecretsBackend;
  private readonly redactor: SecretRedactor;

  constructor(inner: SecretsBackend, redactor: SecretRedactor) {
    this.inner = inner;
    this.redactor = redactor;
  }

  /** Add every stored secret to the redactor. Returns how many are long enough to redact. */
  async preload(): Promise<number> {
    let count = 0;
    for (const listed of await this.inner.list()) {
      const entry = await this.get(listed.name);
      const isRedacted = entry !== null && this.redactor.add(entry.name, entry.value);
      count += isRedacted ? 1 : 0;
    }
    return count;
  }

  async get(name: string): Promise<SecretEntry | null> {
    const entry = await this.inner.get(name);
    if (entry !== null) {
      this.redactor.add(entry.name, entry.value);
    }
    return entry;
  }

  async list(): Promise<SecretListEntry[]> {
    return this.inner.list();
  }

  async set(name: string, value: string, label: string): Promise<void> {
    await this.inner.set(name, value, label);
    this.redactor.add(name, value);
  }

  async delete(name: string): Promise<boolean> {
    const deleted = await this.inner.delete(name);
    this.redactor.remove(name);
    return deleted;
  }
}
