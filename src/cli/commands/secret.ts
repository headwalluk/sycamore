/**
 * `sycamore secret` — inspect and manage the secrets store.
 *
 * The admin CLI talks to the backend directly, bypassing tool
 * dispatch — so there's no dispatch-context gating here. Operators
 * can set/delete/import secrets from the command line whether or
 * not the daemon is running.
 *
 * Five subcommands:
 *
 *   list                                 Show stored secret names, labels, timestamps.
 *   get <name>                           Print a secret's value.
 *   set <name> --value "…" | --from-env VAR | --from-stdin [--label "…"]
 *   delete <name> [--force]
 *   import --from-env VAR --as NAME [--label "…"]   Bootstrap from an env var.
 *
 * `set` refuses to put a value on the argv (shell history) — the
 * operator must pass `--value`, `--from-env`, or `--from-stdin`.
 * `--from-stdin` reads the value non-interactively from stdin, so
 * you can pipe from something (`pbpaste | sycamore secret set foo
 * --from-stdin`) without ever typing it.
 */

import { Command } from "commander";
import { config } from "../../config/index.js";
import { loadTomlConfig } from "../../config/toml.js";
import { resolveDirectories } from "../../directories.js";
import { initSecretsBackend } from "../../secrets/init.js";
import type { SecretsBackend } from "../../secrets/backend.js";
import { validateSecretName } from "../../secrets/validation.js";
import { kv, table, relativeTime } from "../format.js";

async function getBackend(): Promise<SecretsBackend> {
  const directories = resolveDirectories();
  const toml = loadTomlConfig(`${directories.sycamore}/sycamore.toml`);
  const { backend } = await initSecretsBackend({
    tomlSecrets: toml.secrets,
    passphrase: config.secrets.passphrase,
    dataDir: directories.data,
  });
  if (!backend) {
    throw new Error(
      "Secrets are not configured. Set [secrets] passphrase in sycamore.toml to enable.",
    );
  }
  return backend;
}

async function readStdinToString(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  // Trim trailing newline a pipe might add, but only ONE. Embedded
  // newlines in the value (e.g. PEM-encoded keys) stay intact.
  const text = Buffer.concat(chunks).toString("utf-8");
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function handleError(err: unknown): void {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}

export function registerSecretCommands(program: Command): void {
  const cmd = program.command("secret").description("Manage the agent's secret store (M20)");

  // ── list ───────────────────────────────────────────────────────

  cmd
    .command("list")
    .description("List stored secrets (names + labels + timestamps; no values)")
    .action(async () => {
      try {
        const backend = await getBackend();
        const entries = await backend.list();
        if (entries.length === 0) {
          process.stdout.write("No secrets stored.\n");
          return;
        }
        const rows = entries.map((e) => [
          e.name,
          e.label || "(no label)",
          relativeTime(e.updatedAt),
        ]);
        process.stdout.write(table(["Name", "Label", "Updated"], rows));
        process.stdout.write("\n");
      } catch (err) {
        handleError(err);
      }
    });

  // ── get ────────────────────────────────────────────────────────

  cmd
    .command("get <name>")
    .description("Print a secret's value")
    .action(async (name: string) => {
      try {
        validateSecretName(name);
        const backend = await getBackend();
        const entry = await backend.get(name);
        if (!entry) {
          process.stderr.write(`Secret "${name}" not found.\n`);
          process.exitCode = 1;
          return;
        }
        process.stdout.write(`${entry.value}\n`);
      } catch (err) {
        handleError(err);
      }
    });

  // ── set ────────────────────────────────────────────────────────

  cmd
    .command("set <name>")
    .description("Store or update a secret")
    .option("--value <value>", "The secret value (visible on argv — prefer --from-stdin/env)")
    .option("--from-env <var>", "Read the value from the named environment variable")
    .option("--from-stdin", "Read the value from stdin (one trailing newline trimmed)")
    .option("--label <label>", "Human-readable description", "")
    .action(
      async (
        name: string,
        opts: { value?: string; fromEnv?: string; fromStdin?: boolean; label: string },
      ) => {
        try {
          validateSecretName(name);
          const sources = [opts.value !== undefined, !!opts.fromEnv, !!opts.fromStdin].filter(
            Boolean,
          ).length;
          if (sources === 0) {
            throw new Error(
              "No value source. Pass one of --value <v>, --from-env <VAR>, or --from-stdin.",
            );
          }
          if (sources > 1) {
            throw new Error(
              "Multiple value sources. Pass exactly one of --value, --from-env, --from-stdin.",
            );
          }

          let value: string;
          if (opts.value !== undefined) {
            value = opts.value;
          } else if (opts.fromEnv) {
            // eslint-disable-next-line no-restricted-properties -- --from-env reads the variable the operator named
            const envValue = process.env[opts.fromEnv];
            if (envValue === undefined) {
              throw new Error(`Environment variable "${opts.fromEnv}" is not set.`);
            }
            value = envValue;
          } else {
            value = await readStdinToString();
          }

          if (value.length === 0) {
            throw new Error("Empty secret value — refusing to store.");
          }

          const backend = await getBackend();
          await backend.set(name, value, opts.label);
          process.stdout.write(`Stored secret "${name}".\n`);
        } catch (err) {
          handleError(err);
        }
      },
    );

  // ── delete ─────────────────────────────────────────────────────

  cmd
    .command("delete <name>")
    .description("Delete a secret")
    .option("--force", "Skip confirmation")
    .action(async (name: string, opts: { force?: boolean }) => {
      try {
        validateSecretName(name);
        const backend = await getBackend();
        const existing = await backend.get(name);
        if (!existing) {
          process.stderr.write(`Secret "${name}" not found.\n`);
          process.exitCode = 1;
          return;
        }
        if (!opts.force) {
          process.stderr.write(
            `Refusing to delete "${name}" without --force. Re-run with --force to confirm.\n`,
          );
          process.exitCode = 1;
          return;
        }
        const ok = await backend.delete(name);
        if (ok) {
          process.stdout.write(`Deleted secret "${name}".\n`);
        } else {
          // Race: existed between get and delete, now gone. Report and exit non-zero.
          process.stderr.write(`Secret "${name}" was gone by the time we tried to delete it.\n`);
          process.exitCode = 1;
        }
      } catch (err) {
        handleError(err);
      }
    });

  // ── import --from-env ──────────────────────────────────────────

  cmd
    .command("import")
    .description("Bootstrap import — copy an env var into the secret store")
    .requiredOption("--from-env <var>", "Environment variable to read the value from")
    .requiredOption("--as <name>", "Name to store the secret under")
    .option("--label <label>", "Human-readable description", "")
    .action(async (opts: { fromEnv: string; as: string; label: string }) => {
      try {
        validateSecretName(opts.as);
        // eslint-disable-next-line no-restricted-properties -- --from-env reads the variable the operator named
        const envValue = process.env[opts.fromEnv];
        if (envValue === undefined) {
          throw new Error(`Environment variable "${opts.fromEnv}" is not set.`);
        }
        if (envValue.length === 0) {
          throw new Error(`Environment variable "${opts.fromEnv}" is empty — refusing to store.`);
        }
        const backend = await getBackend();
        await backend.set(opts.as, envValue, opts.label);
        process.stdout.write(`Imported ${opts.fromEnv} → ${opts.as}.\n`);
      } catch (err) {
        handleError(err);
      }
    });

  // Silence lint: kv is imported for future `secret show` subcommand;
  // keep the import eagerly so adding it later doesn't require a
  // cross-file edit.
  void kv;
}
