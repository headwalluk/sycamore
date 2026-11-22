/**
 * Provider registration — shared between the daemon bootstrap
 * (src/app.ts) and the admin CLI (src/cli/commands/model.ts).
 *
 * Inspects the env for built-in API keys (Anthropic, OpenRouter) and a
 * TomlProvidersConfig for LocalProviders. Registers each configured
 * provider in the module-level registry, and returns both a
 * human-readable summary (for the startup banner) and the list of
 * registered provider instances (for handing to the catalogue).
 */

import { config } from "../config/index.js";
import { parseLocalProviderConfigs, type TomlProvidersConfig } from "../config/toml.js";
import { log } from "../lib/log.js";
import type { ProviderSummaryEntry } from "../lib/startup-summary.js";
import { AnthropicProvider } from "./anthropic.js";
import { OpenRouterProvider } from "./openrouter.js";
import { LocalProvider } from "./local.js";
import { getProvider, registerProvider, type ModelProvider } from "./base.js";

export interface InitProvidersResult {
  summary: ProviderSummaryEntry[];
  providers: ModelProvider[];
}

export function initProviders(tomlProviders: TomlProvidersConfig): InitProvidersResult {
  const summary: ProviderSummaryEntry[] = [];
  const providers: ModelProvider[] = [];

  if (config.providers.anthropicApiKey) {
    const anthropic = new AnthropicProvider(config.providers.anthropicApiKey);
    registerProvider(anthropic);
    providers.push(anthropic);
    summary.push({ name: "anthropic", status: "configured" });
    log.debug("anthropic provider configured");
  } else {
    summary.push({ name: "anthropic", status: "not configured" });
  }

  if (config.providers.openrouterApiKey) {
    const openrouter = new OpenRouterProvider(config.providers.openrouterApiKey);
    registerProvider(openrouter);
    providers.push(openrouter);
    summary.push({ name: "openrouter", status: "configured" });
    log.debug("openrouter provider configured");
  } else {
    summary.push({ name: "openrouter", status: "not configured" });
  }

  for (const providerConfig of parseLocalProviderConfigs(tomlProviders)) {
    if (getProvider(providerConfig.name) !== undefined) {
      log.warn("local provider skipped — name already registered", {
        name: providerConfig.name,
      });
      continue;
    }
    const local = new LocalProvider(providerConfig);
    registerProvider(local);
    providers.push(local);
    summary.push({ name: providerConfig.name, status: "configured" });
    log.debug("local provider configured", {
      name: providerConfig.name,
      baseUrl: providerConfig.baseUrl,
      protocol: providerConfig.protocol ?? "ollama-native",
    });
  }

  return { summary, providers };
}
