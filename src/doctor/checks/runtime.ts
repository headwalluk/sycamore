/**
 * Runtime checks: the Node version, and whether every model alias leads to a
 * provider that's configured. `--live` also makes one real call per provider,
 * through `sycamore model test` in a child process (provider code imports the
 * logger, which doctor mustn't).
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PROJECT } from "../../constants.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

/** Providers built into Sycamore: configured by an api_key. */
const BUILT_IN_PROVIDERS = ["anthropic", "openrouter"] as const;
/** When [aliases] is empty, Sycamore's built-in aliases all use Anthropic. */
const BUILT_IN_ALIASES_PROVIDER = "anthropic";
/** Guards against an alias loop (a → b → a). */
const MAX_ALIAS_HOPS = 10;
/** One real round trip, with room for a slow provider. */
const LIVE_TEST_TIMEOUT_MS = 90_000;

/** Whether `version` satisfies a ">=X.Y.Z" range (the only form Sycamore uses). */
export function satisfiesMinimum(version: string, range: string): boolean {
  const minimum = range.match(/^>=\s*(\d+)\.(\d+)\.(\d+)$/);
  if (!minimum) return true;
  const have = version.split(".").map((part) => Number(part));
  const need = minimum.slice(1).map((part) => Number(part));
  for (let index = 0; index < need.length; index++) {
    const difference = (have[index] ?? 0) - (need[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

function nodeResult(): CheckResult {
  const version = process.versions.node;
  if (satisfiesMinimum(version, PROJECT.NODE_ENGINE)) {
    return { status: CHECK_STATUS.ok, message: `Node ${version} (needs ${PROJECT.NODE_ENGINE})` };
  }
  return {
    status: CHECK_STATUS.error,
    message: `Node ${version} is too old: Sycamore ${PROJECT.VERSION} needs ${PROJECT.NODE_ENGINE}`,
    fix: "upgrade Node, then reinstall Sycamore",
  };
}

type AliasTable = Record<string, unknown>;

/** The "provider/model" an alias ends at, following alias-to-alias references. */
export function resolveAliasTarget(aliases: AliasTable, name: string): string | null {
  let current: unknown = aliases[name];
  for (let hop = 0; hop < MAX_ALIAS_HOPS; hop++) {
    const target =
      typeof current === "string" ? current : (current as { model?: unknown } | undefined)?.model;
    if (typeof target !== "string") return null;
    if (target.includes("/")) return target;
    current = aliases[target];
  }
  return null;
}

/** Which providers are configured: built-ins with a key, local ones with a base_url. */
export function configuredProviders(providers: Record<string, unknown>): Set<string> {
  const configured = new Set<string>();
  for (const [name, section] of Object.entries(providers)) {
    const table = (section ?? {}) as Record<string, unknown>;
    const isBuiltIn = (BUILT_IN_PROVIDERS as readonly string[]).includes(name);
    const hasKey = typeof table.api_key === "string" && table.api_key.trim().length > 0;
    const hasBaseUrl = typeof table.base_url === "string";
    if ((isBuiltIn && hasKey) || (!isBuiltIn && hasBaseUrl)) configured.add(name);
  }
  return configured;
}

export function aliasResults(raw: Record<string, unknown>): CheckResult[] {
  const aliases = (raw.aliases ?? {}) as AliasTable;
  const providers = configuredProviders((raw.providers ?? {}) as Record<string, unknown>);
  const names = Object.keys(aliases);

  if (names.length === 0) {
    const hasAnthropic = providers.has(BUILT_IN_ALIASES_PROVIDER);
    return [
      hasAnthropic
        ? {
            status: CHECK_STATUS.ok,
            message: "no [aliases], so the built-in ones are used, and Anthropic is configured",
          }
        : {
            status: CHECK_STATUS.error,
            message:
              "no [aliases], so the built-in ones are used, but they need Anthropic and it has no api_key",
            fix: "set [providers.anthropic] api_key, or define your own [aliases]",
          },
    ];
  }

  const results: CheckResult[] = [];
  for (const name of names) {
    const target = resolveAliasTarget(aliases, name);
    if (target === null) {
      results.push({
        status: CHECK_STATUS.error,
        message: `alias ${name} doesn't lead to a "provider/model" (a missing alias, or a loop)`,
        fix: `fix [aliases] ${name}`,
      });
      continue;
    }
    const provider = target.split("/")[0] ?? "";
    if (!providers.has(provider)) {
      results.push({
        status: CHECK_STATUS.error,
        message: `alias ${name} uses ${target}, but provider ${provider} isn't configured`,
        fix: `add [providers.${provider}] with its api_key (or base_url for a local provider)`,
      });
    }
  }
  if (results.length === 0) {
    results.push({
      status: CHECK_STATUS.ok,
      message: `${names.length} aliases, each using a configured provider (${[...providers].sort().join(", ")})`,
    });
  }
  return results;
}

/** One alias per configured provider, for --live. */
function aliasPerProvider(raw: Record<string, unknown>): Map<string, string> {
  const aliases = (raw.aliases ?? {}) as AliasTable;
  const chosen = new Map<string, string>();
  for (const name of Object.keys(aliases)) {
    const target = resolveAliasTarget(aliases, name);
    const provider = target?.split("/")[0];
    if (provider && !chosen.has(provider)) chosen.set(provider, name);
  }
  return chosen;
}

function liveResults(raw: Record<string, unknown>): CheckResult[] {
  const cli = fileURLToPath(new URL("../../cli/index.js", import.meta.url));
  const results: CheckResult[] = [];
  for (const [provider, alias] of aliasPerProvider(raw)) {
    const child = spawnSync(process.execPath, [...process.execArgv, cli, "model", "test", alias], {
      encoding: "utf-8",
      timeout: LIVE_TEST_TIMEOUT_MS,
    });
    if (child.status === 0) {
      results.push({
        status: CHECK_STATUS.ok,
        message: `${provider} answered a real request (alias ${alias})`,
      });
      continue;
    }
    const output = `${child.stdout ?? ""}${child.stderr ?? ""}`.trim().split("\n").filter(Boolean);
    results.push({
      status: CHECK_STATUS.error,
      message: `${provider} didn't answer (alias ${alias}): ${output[output.length - 1] ?? "no output"}`,
      fix: `sycamore model test ${alias}`,
    });
  }
  return results;
}

export const runtimeGroup: CheckGroup = {
  name: "Runtime",
  run: (ctx: DoctorContext) => {
    const results: CheckResult[] = [nodeResult()];
    const raw = ctx.toml.raw;
    if (!raw) {
      results.push({
        status: CHECK_STATUS.skipped,
        message: "aliases skipped: the config didn't load",
      });
      return results;
    }
    results.push(...aliasResults(raw));
    if (ctx.options.live) {
      const isConfigValid = ctx.toml.parsed !== undefined;
      results.push(
        ...(isConfigValid
          ? liveResults(raw)
          : [
              {
                status: CHECK_STATUS.skipped,
                message: "live calls skipped: the config didn't load",
              },
            ]),
      );
    }
    return results;
  },
};
