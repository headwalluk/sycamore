/**
 * Backend registry for the `web_search` tool.
 *
 * Thin lookup table: backends register themselves at startup, the
 * operator's `[tools.web_search] backend = "..."` setting selects one,
 * and the tool layer calls it for every search.
 */

import { log } from "../../lib/log.js";
import type { WebSearchBackend } from "./types.js";

export class WebSearchRegistry {
  /** All registered backends, by `backend.name`. */
  private readonly backends = new Map<string, WebSearchBackend>();

  /**
   * Register a backend. Called at startup for each backend implementation
   * the build ships. Throws on duplicate names — a build-time bug, not
   * a runtime condition.
   */
  register(backend: WebSearchBackend): void {
    if (this.backends.has(backend.name)) {
      throw new Error(`Duplicate web_search backend registration: "${backend.name}"`);
    }
    this.backends.set(backend.name, backend);
    log.debug("web_search backend registered", { backend: backend.name });
  }

  /** Look up a backend by name. */
  get(name: string): WebSearchBackend | undefined {
    return this.backends.get(name);
  }

  /**
   * Resolve the operator-selected backend from config.
   *
   * Fails loudly if the configured name doesn't match any registered
   * backend — the agent doesn't start with a misconfigured `web_search`.
   * This matches the CLAUDE.md rule: misconfiguration is a startup
   * failure, not a runtime surprise.
   */
  select(name: string): WebSearchBackend {
    const backend = this.backends.get(name);
    if (!backend) {
      throw new Error(
        `Unknown web_search backend: "${name}". ` +
          `Registered backends: ${this.listNames().join(", ") || "(none)"}. ` +
          `Check [tools.web_search] backend = "..." in sycamore.toml.`,
      );
    }
    log.info("web_search backend selected", { backend: backend.name });
    return backend;
  }

  /** All registered backend names, sorted for stable error messages. */
  listNames(): string[] {
    return [...this.backends.keys()].sort();
  }

  /** All registered backends. */
  list(): WebSearchBackend[] {
    return [...this.backends.values()];
  }
}
