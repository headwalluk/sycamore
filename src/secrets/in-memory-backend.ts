/**
 * In-memory secrets backend.
 *
 * Used for tests and for any call site that wants a backend that
 * doesn't touch disk. State lives in a `Map` keyed by secret name,
 * populated by `set` and cleared when the instance goes out of
 * scope. Not suitable for production — restart loses all secrets.
 *
 * The encrypted-file backend (M20.2) is the default production
 * backend; this one exists so the tool layer and admin CLI can be
 * tested without an encryption passphrase.
 */

import type { SecretEntry, SecretListEntry, SecretsBackend } from "./backend.js";

export class InMemorySecretsBackend implements SecretsBackend {
  private readonly store: Map<string, SecretEntry> = new Map();
  private readonly now: () => string;

  constructor(options?: { now?: () => string }) {
    this.now = options?.now ?? (() => new Date().toISOString());
  }

  async get(name: string): Promise<SecretEntry | null> {
    return this.store.get(name) ?? null;
  }

  async list(): Promise<SecretListEntry[]> {
    return [...this.store.values()]
      .map((entry) => {
        const { value: unusedValue, ...rest } = entry;
        return rest;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async set(name: string, value: string, label: string): Promise<void> {
    const now = this.now();
    const existing = this.store.get(name);
    this.store.set(name, {
      name,
      value,
      label,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  async delete(name: string): Promise<boolean> {
    return this.store.delete(name);
  }
}
