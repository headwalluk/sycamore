/**
 * Startup-time alias validation against the model catalogue.
 *
 * Purpose: catch typo'd aliases at boot rather than at 3am during a
 * cron fire. An alias pointing at a model Sycamore can't see becomes
 * a 404 on first dispatch otherwise — the memory/scheduler plumbing
 * has no way to tell "the alias is wrong" from "the provider is
 * transiently unhappy", so by the time the operator notices, the
 * failure is tangled up with whatever they were trying to do.
 *
 * Severity model:
 *
 * - `error` — the config is wrong and needs fixing. An unknown
 *   provider name; a known provider that returned its model list
 *   cleanly but doesn't serve the requested model. Blocks daemon
 *   startup.
 * - `warning` — Sycamore couldn't verify. The provider's listModels()
 *   errored (transient network, wrong LAN bind, rate limit) — we
 *   don't know if the model exists or not. Doesn't block startup —
 *   the alias might be fine and the failure will surface at first use
 *   with a real error.
 *
 * Aliases that chain through intermediate names (`default → chat →
 * anthropic/...`) are walked all the way to the concrete target
 * before validation. Unresolvable chains (cycles, unknown inner
 * aliases) surface as their own error.
 */

import type { AliasMap } from "./aliases.js";
import { resolveAlias } from "./aliases.js";
import type { ModelCatalogue } from "./catalogue.js";

export type AliasValidationSeverity = "error" | "warning";

/**
 * Inline-list threshold. Providers with this many models or fewer get
 * their model list spelled out in the error hint; larger ones get a
 * `sycamore model list` pointer. Chosen to accommodate a small local
 * box (5-10 models) inline while keeping OpenRouter (300+ models) from
 * drowning the terminal.
 */
const SHORT_LIST_LIMIT = 10;

export interface AliasValidationIssue {
  severity: AliasValidationSeverity;
  alias: string;
  /** The final `provider/model` target, when resolvable. */
  target?: string;
  /** Short machine-readable classification. */
  reason: "unknown-provider" | "unknown-model" | "provider-unreachable" | "unresolvable-chain";
  message: string;
  /** One-line hint the operator can act on directly. */
  hint?: string;
}

/**
 * Walk every alias in the map, resolve it to a concrete provider/model,
 * and check the catalogue. Returns all issues — callers decide whether
 * to block startup on errors, log warnings, or both.
 */
export async function validateAliases(
  aliasMap: AliasMap,
  catalogue: ModelCatalogue,
): Promise<AliasValidationIssue[]> {
  const issues: AliasValidationIssue[] = [];
  const entries = await catalogue.list({ refresh: false });
  const knownProviders = new Set(catalogue.knownProviderNames());

  // Pre-group catalogued models by provider so we can render an
  // available-models hint without a second pass.
  const modelsByProvider = new Map<string, string[]>();
  for (const entry of entries) {
    const slash = entry.id.indexOf("/");
    if (slash < 0) continue;
    const providerName = entry.id.slice(0, slash);
    const modelName = entry.id.slice(slash + 1);
    const list = modelsByProvider.get(providerName) ?? [];
    list.push(modelName);
    modelsByProvider.set(providerName, list);
  }

  for (const aliasName of Object.keys(aliasMap)) {
    let target: string;
    try {
      const resolved = resolveAlias(aliasName, aliasMap);
      target = `${resolved.target.provider}/${resolved.target.model}`;
    } catch (err) {
      issues.push({
        severity: "error",
        alias: aliasName,
        reason: "unresolvable-chain",
        message:
          `alias "${aliasName}" can't be resolved to a concrete provider/model: ` +
          (err instanceof Error ? err.message : String(err)),
        hint: "check for cycles in your alias map or unknown intermediate alias names.",
      });
      continue;
    }

    const slash = target.indexOf("/");
    const providerName = target.slice(0, slash);
    const modelName = target.slice(slash + 1);

    if (!knownProviders.has(providerName)) {
      const registered = [...knownProviders].sort().join(", ") || "(none)";
      issues.push({
        severity: "error",
        alias: aliasName,
        target,
        reason: "unknown-provider",
        message: `alias "${aliasName}" → "${target}": unknown provider "${providerName}".`,
        hint:
          `registered providers: ${registered}. Add a [providers.${providerName}] ` +
          `section to sycamore.toml or point the alias at an existing provider.`,
      });
      continue;
    }

    const status = await catalogue.getProviderStatus(providerName);
    const hasEntry = entries.some((e) => e.id === target);

    if (hasEntry) continue;

    if (status === "errored") {
      issues.push({
        severity: "warning",
        alias: aliasName,
        target,
        reason: "provider-unreachable",
        message:
          `alias "${aliasName}" → "${target}": couldn't verify (provider ` +
          `"${providerName}" listModels failed).`,
        hint:
          `alias might still be fine — check network reachability and provider ` +
          `credentials. Will fail loudly at first use if the model is actually missing.`,
      });
      continue;
    }

    const available = modelsByProvider.get(providerName) ?? [];
    // Short lists get rendered inline (useful for a small local box where
    // the operator can eyeball what's actually there). Long lists get
    // deferred to the CLI — inlining 300+ OpenRouter models makes the
    // error message unreadable and buries the actual finding.
    const availableHint =
      available.length === 0
        ? `no models found on ${providerName} — check the provider's configuration.`
        : available.length <= SHORT_LIST_LIMIT
          ? `available on ${providerName}: ${[...available].sort().join(", ")}.`
          : `run \`./bin/sycamore model list --all --provider ${providerName}\` to see available models.`;
    issues.push({
      severity: "error",
      alias: aliasName,
      target,
      reason: "unknown-model",
      message: `alias "${aliasName}" → "${target}": model "${modelName}" not found on provider "${providerName}".`,
      hint: availableHint,
    });
  }

  return issues;
}

/** Format an issue as one human-readable line for log output. */
export function formatAliasValidationIssue(issue: AliasValidationIssue): string {
  return issue.hint ? `${issue.message} ${issue.hint}` : issue.message;
}
