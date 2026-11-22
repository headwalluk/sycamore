/**
 * Secrets backend wiring — shared between the daemon startup path
 * (`src/app.ts`) and the admin CLI (`src/cli/commands/secret.ts`).
 *
 * Resolution rules:
 *
 * - If `backend` is unset AND `passphrase` is unset → secrets are
 *   not configured. Returns `null`. Tools should be left unregistered
 *   and `sycamore secret …` CLI surfaces an operator-friendly "not
 *   configured" message.
 * - If `backend` is set but `passphrase` is missing → same as above
 *   (null return, tools unavailable) but with a `log.warn` so the
 *   operator sees they've half-configured secrets.
 * - If `backend` is set AND `passphrase` is set → instantiate the
 *   backend and run a liveness probe (calls `list()` to force
 *   decryption). If the probe fails, throw. This is the "loud
 *   failure on startup" posture Paul asked for — if the operator
 *   has set up secrets and we can't access them, something is wrong
 *   and the daemon should not pretend to be healthy.
 *
 * The tool + CLI layers receive an optional `SecretsBackend | null`
 * and decide how to behave when absent.
 */

import { homedir } from "node:os";
import { log } from "../lib/log.js";
import { expandPath } from "../directories.js";
import type { TomlSecretsConfig } from "../config/toml.js";
import type { SecretsBackend } from "./backend.js";
import { EncryptedFileBackend } from "./encrypted-file-backend.js";

export interface InitSecretsOptions {
  /** Parsed `[secrets]` TOML section. Defaulted to `{}` by the loader. */
  tomlSecrets: TomlSecretsConfig;
  /** Value of `SECRETS_PASSPHRASE` from `config.secrets.passphrase`. */
  passphrase: string | undefined;
  /** Directory under which the default secrets file lives. */
  dataDir: string;
}

/**
 * Summary of the secrets subsystem's startup state — consumed by the
 * startup banner so operators can see at a glance whether the secrets
 * tools are available.
 *
 * - `not-configured`: operator hasn't asked for secrets at all.
 *   Secret tools absent from the registry; no tools or CLI bootstrap
 *   will do anything useful. Fresh installs start here.
 * - `incomplete`: `[secrets]` is configured in TOML but
 *   `SECRETS_PASSPHRASE` is unset in `.env`. Half-configured — the
 *   operator likely meant to enable secrets but forgot the env side.
 *   Secret tools stay absent; banner shows this as a warning.
 * - `ready`: fully configured and the startup liveness probe
 *   decrypted the store successfully. Secret tools are registered
 *   and usable. `path` carries the filesystem location.
 */
export interface SecretsStatus {
  state: "not-configured" | "incomplete" | "ready";
  /** Backend file path, set only when `state === "ready"`. */
  path?: string;
}

export interface InitSecretsResult {
  backend: SecretsBackend | null;
  status: SecretsStatus;
}

/**
 * Instantiate the configured secrets backend and report its state for
 * the startup banner. `backend` is null when secrets aren't available
 * (either unconfigured or half-configured); `status.state` tells
 * callers which of the three resolution branches happened. Throws
 * when configured-but-broken — startup liveness-probe failure is
 * surfaced, not masked.
 */
export async function initSecretsBackend(options: InitSecretsOptions): Promise<InitSecretsResult> {
  const backendName = options.tomlSecrets.backend ?? "encrypted-file";
  const hasPassphrase = !!options.passphrase;

  // Detect "operator hasn't configured anything" — both the TOML
  // section is empty AND no passphrase. In that case, stay silent:
  // we don't want every sycamore install to log a warn just because
  // they haven't opted into secrets.
  const hasExplicitToml =
    options.tomlSecrets.backend !== undefined || options.tomlSecrets.file !== undefined;

  if (!hasExplicitToml && !hasPassphrase) {
    log.debug("secrets: not configured — tools will not be available");
    return { backend: null, status: { state: "not-configured" } };
  }

  if (!hasPassphrase) {
    log.warn(
      "secrets backend configured but SECRETS_PASSPHRASE is unset — " +
        "secret tools will not be available. Set SECRETS_PASSPHRASE in .env to enable.",
    );
    return { backend: null, status: { state: "incomplete" } };
  }

  if (backendName !== "encrypted-file") {
    throw new Error(
      `secrets backend "${backendName}" is not supported in this version. ` +
        `Only "encrypted-file" is available. Future adapters (pass, keepassxc, vault) ` +
        `will plug in here without core changes.`,
    );
  }

  const filePath = resolveSecretsFilePath(options.tomlSecrets.file, options.dataDir);
  const backend = new EncryptedFileBackend({
    filePath,
    passphrase: options.passphrase!,
  });

  // Liveness probe. Force a load so a wrong-passphrase / corrupted-file
  // condition surfaces at startup rather than at first tool use.
  try {
    await backend.list();
  } catch (err) {
    throw new Error(
      `secrets backend configured but unusable at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  // No "ready" log here: the admin CLI shares this path, and `secret get`
  // must print the value and nothing else. The daemon logs readiness itself.
  return { backend, status: { state: "ready", path: filePath } };
}

function resolveSecretsFilePath(override: string | undefined, dataDir: string): string {
  if (override) return expandPath(override, homedir());
  return `${dataDir}/secrets.enc`;
}
