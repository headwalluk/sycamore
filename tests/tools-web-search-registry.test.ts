import { describe, it, expect } from "vitest";
import { WebSearchRegistry } from "../src/tools/web-search/registry.js";
import type {
  NormalizedWebSearchRequest,
  WebSearchBackend,
  WebSearchBackendOutcome,
} from "../src/tools/web-search/types.js";

/** Minimal no-op backend for tests. */
function makeBackend(name: string): WebSearchBackend {
  return {
    name,
    async fetch(unused: NormalizedWebSearchRequest): Promise<WebSearchBackendOutcome> {
      return { ok: true, result: { results: [] } };
    },
  } as unknown as WebSearchBackend;
}

describe("WebSearchRegistry", () => {
  it("registers a backend and retrieves it by name", () => {
    const registry = new WebSearchRegistry();
    const backend = makeBackend("brave");
    registry.register(backend);
    expect(registry.get("brave")).toBe(backend);
  });

  it("returns undefined for an unregistered name", () => {
    const registry = new WebSearchRegistry();
    expect(registry.get("missing")).toBeUndefined();
  });

  it("throws on duplicate registration", () => {
    const registry = new WebSearchRegistry();
    registry.register(makeBackend("brave"));
    expect(() => registry.register(makeBackend("brave"))).toThrow(
      'Duplicate web_search backend registration: "brave"',
    );
  });

  it("select() returns the named backend", () => {
    const registry = new WebSearchRegistry();
    const backend = makeBackend("brave");
    registry.register(backend);
    expect(registry.select("brave")).toBe(backend);
  });

  it("select() throws with a useful message when the backend is unknown", () => {
    const registry = new WebSearchRegistry();
    registry.register(makeBackend("brave"));
    registry.register(makeBackend("searxng"));
    expect(() => registry.select("tavily")).toThrow(
      /Unknown web_search backend: "tavily"\. Registered backends: brave, searxng/,
    );
  });

  it("select() throws clearly when no backends are registered", () => {
    const registry = new WebSearchRegistry();
    expect(() => registry.select("brave")).toThrow(/Registered backends: \(none\)/);
  });

  it("listNames() returns sorted backend names", () => {
    const registry = new WebSearchRegistry();
    registry.register(makeBackend("searxng"));
    registry.register(makeBackend("brave"));
    expect(registry.listNames()).toEqual(["brave", "searxng"]);
  });
});
