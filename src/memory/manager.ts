/**
 * Memory strategy manager.
 *
 * Registers named strategies at startup and resolves the active one
 * from config. Fails loudly if the configured name doesn't match any
 * registered strategy.
 */

import { log } from "../lib/log.js";
import type { MemoryStrategy } from "./types.js";

const strategies = new Map<string, MemoryStrategy>();

/** Register a strategy. Called at startup for each strategy in src/memory/strategies/. */
export function registerStrategy(strategy: MemoryStrategy): void {
  if (strategies.has(strategy.name)) {
    throw new Error(`Duplicate memory strategy registration: "${strategy.name}"`);
  }
  strategies.set(strategy.name, strategy);
  log.debug("memory strategy registered", { name: strategy.name });
}

/**
 * Resolve the active strategy by name. Throws if the name doesn't
 * match any registered strategy — this is a startup failure, not a
 * runtime condition.
 */
export function resolveStrategy(name: string): MemoryStrategy {
  const strategy = strategies.get(name);
  if (!strategy) {
    const available = [...strategies.keys()].sort().join(", ");
    throw new Error(
      `Unknown memory strategy: "${name}". Available strategies: ${available || "(none registered)"}`,
    );
  }
  log.info("memory strategy active", { name: strategy.name });
  return strategy;
}

/** List all registered strategy names. Useful for error messages and introspection. */
export function listStrategies(): string[] {
  return [...strategies.keys()].sort();
}

/**
 * Clear all registered strategies. Only used in tests to reset state
 * between test cases.
 */
export function clearStrategies(): void {
  strategies.clear();
}
