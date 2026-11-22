/**
 * Backend registry for the `web_fetch` tool.
 *
 * Thin lookup table: backends register themselves at startup, the
 * operator's `[tools.web_fetch] backend = "..."` setting selects one,
 * and the tool layer calls it for every fetch.
 */

import { log } from "../../lib/log.js";
import type { WebFetchBackend } from "./types.js";

export class WebFetchRegistry {
  /** All registered backends, by `backend.name`. */
  private readonly backends = new Map<string, WebFetchBackend>();

  /**
   * Register a backend. Called at startup for each backend implementation
   * the build ships. Throws on duplicate names — a build-time bug, not
   * a runtime condition.
   */
  register(backend: WebFetchBackend): void {
    if (this.backends.has(backend.name)) {
      throw new Error(`Duplicate web_fetch backend registration: "${backend.name}"`);
    }
    this.backends.set(backend.name, backend);
    log.debug("web_fetch backend registered", { backend: backend.name });
  }

  /** Look up a backend by name. */
  get(name: string): WebFetchBackend | undefined {
    return this.backends.get(name);
  }

  /**
   * Resolve the operator-selected backend from config.
   *
   * Fails loudly if the configured name doesn't match any registered
   * backend — the agent doesn't start with a misconfigured `web_fetch`.
   * This matches the CLAUDE.md rule: misconfiguration is a startup
   * failure, not a runtime surprise.
   */
  select(name: string): WebFetchBackend {
    const backend = this.backends.get(name);
    if (!backend) {
      throw new Error(
        `Unknown web_fetch backend: "${name}". ` +
          `Registered backends: ${this.listNames().join(", ") || "(none)"}. ` +
          `Check [tools.web_fetch] backend = "..." in sycamore.toml.`,
      );
    }
    log.info("web_fetch backend selected", { backend: backend.name });
    return backend;
  }

  /** All registered backend names, sorted for stable error messages. */
  listNames(): string[] {
    return [...this.backends.keys()].sort();
  }

  /** All registered backends. */
  list(): WebFetchBackend[] {
    return [...this.backends.values()];
  }
}
