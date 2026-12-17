/**
 * Pluggable secrets backend contract.
 *
 * The secret tools (`secret_get`, `secret_list`, `secret_set`,
 * `secret_delete`) and the admin CLI (`sycamore secret …`) all talk
 * to this interface — concrete implementations (encrypted file, pass,
 * KeePassXC, Vault, …) plug in without the tool layer or the CLI
 * caring which backend is in play.
 *
 * The tool layer handles validation, dispatch-context gating, and
 * audit logging. Backends are dumb storage adapters: they accept
 * what the caller gives them.
 */

/** A full secret record. Returned by `get`. */
export interface SecretEntry {
  name: string;
  value: string;
  label: string;
  /** ISO-8601 timestamp of the first time this name was stored. */
  createdAt: string;
  /** ISO-8601 timestamp of the most recent `set` call for this name. */
  updatedAt: string;
}

/**
 * A secret record without its value. Returned by `list` — safe to
 * include in LLM context or audit logs because no secret material
 * is present.
 */
export type SecretListEntry = Omit<SecretEntry, "value">;

/**
 * The contract every backend implements. `set`, `get`, `list`,
 * `delete` are the four operations the secret tools map onto.
 */
/** One secret to store with `setMany`. */
export interface SecretInput {
  name: string;
  value: string;
  label: string;
}

export interface SecretsBackend {
  /**
   * Retrieve a secret by name. Returns the full entry (including
   * value) or `null` when no secret with that name exists. Must not
   * throw on "not found" — that's a routine caller case.
   */
  get(name: string): Promise<SecretEntry | null>;

  /**
   * List every stored secret as name + label + timestamps. Never
   * returns values. Sorted by name ascending — callers that need a
   * different order sort client-side.
   */
  list(): Promise<SecretListEntry[]>;

  /**
   * Store or update a secret. On update, `createdAt` is preserved;
   * `updatedAt` is refreshed to the current time. `label` is
   * overwritten on update — passing `""` to blank it is legal.
   */
  set(name: string, value: string, label: string): Promise<void>;

  /**
   * Store or update several secrets as one change: either all of them are
   * stored or none is, and no other writer's change is undone. Each follows
   * the same rules as `set`.
   */
  setMany(secrets: readonly SecretInput[]): Promise<void>;

  /**
   * Delete a secret. Returns `true` when a record was removed,
   * `false` when no secret with that name existed (idempotent —
   * calling delete twice on the same name isn't an error).
   */
  delete(name: string): Promise<boolean>;
}
