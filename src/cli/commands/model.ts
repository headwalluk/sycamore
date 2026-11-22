/**
 * `sycamore model` — inspect the model catalogue from the CLI.
 *
 * Two subcommands:
 *   - `list` — tabular overview of configured / aliased models.
 *   - `show <id>` — full record for one model.
 *
 * The CLI instantiates its own ModelCatalogue per invocation (no
 * running-daemon assumption) — loads the TOML, registers providers
 * via the shared init, builds a catalogue, renders output, exits.
 */

import { Command } from "commander";
import { loadTomlConfig, parseModelOverrides } from "../../config/toml.js";
import { resolveDirectories } from "../../directories.js";
import { buildAliasMap, resolveAlias, type ResolvedAlias } from "../../providers/aliases.js";
import { getProvider } from "../../providers/base.js";
import { ModelCatalogue, type ModelCatalogueEntry } from "../../providers/catalogue.js";
import { initProviders } from "../../providers/init.js";
import { isTextBlock, type CanonicalRequest } from "../../providers/types.js";
import { table, kv } from "../format.js";

/** Output budget for the `model test` connectivity probe — a few tokens is plenty for "ok". */
const MODEL_TEST_MAX_TOKENS = 16;

// ── Formatting helpers ────────────────────────────────────────────

/** Render a context-window value in openclaw-style "<n>k" form. */
export function formatContext(n: number | undefined): string {
  if (n === undefined) return "-";
  return `${Math.round(n / 1000)}k`;
}

export function formatBool(b: boolean): string {
  return b ? "yes" : "no";
}

export function formatTags(tags: string[]): string {
  return tags.join(",");
}

export function renderListTable(entries: ModelCatalogueEntry[]): string {
  const rows = entries.map((e) => [
    e.id,
    e.modalities ?? "-",
    formatContext(e.contextTokens),
    formatBool(e.local),
    formatBool(e.auth),
    formatTags(e.tags),
  ]);
  return table(["Model", "Input", "Ctx", "Local", "Auth", "Tags"], rows);
}

/**
 * Apply list-filter options. `--all` keeps every entry; without it
 * only entries with at least one tag survive (matches openclaw's
 * default behaviour — keep the table focused on models the operator
 * has actually wired into an alias). `--provider` filters to one
 * provider prefix.
 */
export function filterListEntries(
  entries: ModelCatalogueEntry[],
  options: { all?: boolean; provider?: string },
): ModelCatalogueEntry[] {
  let filtered = entries;
  if (options.provider) {
    const prefix = `${options.provider}/`;
    filtered = filtered.filter((e) => e.id.startsWith(prefix));
  }
  if (!options.all) {
    filtered = filtered.filter((e) => e.tags.length > 0);
  }
  return filtered;
}

// ── Catalogue construction ────────────────────────────────────────

async function buildCliCatalogue(): Promise<ModelCatalogue> {
  const directories = resolveDirectories();
  const toml = loadTomlConfig(`${directories.sycamore}/sycamore.toml`);
  const { providers } = initProviders(toml.providers);
  const aliasMap = buildAliasMap(Object.keys(toml.aliases).length > 0 ? toml.aliases : undefined);
  const operatorOverrides = parseModelOverrides(toml.providers);
  const cachePath = `${directories.data}/model-cache.json`;

  return new ModelCatalogue({
    providers,
    aliasMap,
    operatorOverrides,
    cachePath,
  });
}

// ── Commands ──────────────────────────────────────────────────────

export function registerModelCommands(program: Command): void {
  const model = program.command("model").description("Inspect the model catalogue (M28)");

  model
    .command("list")
    .description("List models available across all configured providers")
    .option("--all", "show every model the providers expose, not just tagged ones")
    .option("--refresh", "bust remote-provider caches before listing")
    .option("--provider <name>", "filter to a single provider")
    .action(async (options: { all?: boolean; refresh?: boolean; provider?: string }) => {
      const catalogue = await buildCliCatalogue();
      const all = await catalogue.list({ refresh: options.refresh ?? false });
      const filtered = filterListEntries(all, options);

      if (filtered.length === 0) {
        const scope = options.provider ? ` for provider "${options.provider}"` : "";
        const suggestion = options.all
          ? ""
          : " Pass --all to see every model the providers expose.";
        process.stdout.write(`No models found${scope}.${suggestion}\n`);
        return;
      }

      process.stdout.write(renderListTable(filtered));
      process.stdout.write("\n");
    });

  model
    .command("show <id>")
    .description("Show the full catalogue record for one model")
    .action(async (id: string) => {
      const catalogue = await buildCliCatalogue();
      const entry = await catalogue.get(id);

      if (!entry) {
        process.stderr.write(
          `Model "${id}" not found in the catalogue. ` +
            `Run \`sycamore model list --all\` to see everything the providers expose.\n`,
        );
        process.exitCode = 1;
        return;
      }

      process.stdout.write(
        kv([
          ["Model", entry.id],
          ["Input modalities", entry.modalities ?? "(unknown)"],
          ["Context window", formatContext(entry.contextTokens)],
          ["Local", formatBool(entry.local)],
          ["Auth configured", formatBool(entry.auth)],
          ["Tags", entry.tags.length > 0 ? formatTags(entry.tags) : "(none)"],
        ]),
      );
      process.stdout.write("\n");
    });

  model
    .command("test [alias]")
    .description(
      'Send a minimal completion to confirm a provider key works (default alias: "default")',
    )
    .action(async (alias?: string) => {
      const aliasName = alias ?? "default";
      const directories = resolveDirectories();
      const toml = loadTomlConfig(`${directories.sycamore}/sycamore.toml`);
      // Side effect: registers providers in the shared registry so
      // getProvider() can find them. The returned summary is unused here.
      initProviders(toml.providers);
      const aliasMap = buildAliasMap(
        Object.keys(toml.aliases).length > 0 ? toml.aliases : undefined,
      );

      let resolved: ResolvedAlias;
      try {
        resolved = resolveAlias(aliasName, aliasMap);
      } catch (err) {
        process.stderr.write(`${(err as Error).message}\n`);
        process.exitCode = 1;
        return;
      }

      const { provider: providerName, model } = resolved.target;
      const provider = getProvider(providerName);
      if (!provider) {
        process.stderr.write(
          `Provider "${providerName}" is not configured. ` +
            `Alias "${aliasName}" resolves to ${providerName}/${model} — ` +
            `add that provider's API key to sycamore.toml.\n`,
        );
        process.exitCode = 1;
        return;
      }

      const request: CanonicalRequest = {
        target: resolved.target,
        system: [],
        messages: [{ role: "user", content: "Reply with just the word: ok" }],
        tools: [],
        maxTokens: MODEL_TEST_MAX_TOKENS,
        temperature: resolved.params.temperature,
        topP: resolved.params.topP,
      };

      try {
        const response = await provider.send(request);
        const reply = response.content
          .filter(isTextBlock)
          .map((b) => b.text)
          .join("")
          .trim();
        const detail = reply ? ` — replied "${reply}"` : "";
        process.stdout.write(
          `OK: ${providerName}/${model} responded (alias "${aliasName}")${detail}\n`,
        );
      } catch (err) {
        process.stderr.write(
          `FAILED: ${providerName}/${model} (alias "${aliasName}") — ${(err as Error).message}\n`,
        );
        process.exitCode = 1;
      }
    });
}
