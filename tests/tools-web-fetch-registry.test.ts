import { describe, it, expect } from "vitest";
import { WebFetchRegistry } from "../src/tools/web-fetch/registry.js";
import type {
  NormalizedWebFetchRequest,
  WebFetchBackend,
  WebFetchBackendOutcome,
} from "../src/tools/web-fetch/types.js";

/** Minimal no-op backend for tests. */
function makeBackend(name: string): WebFetchBackend {
  return {
    name,
    async fetch(unused: NormalizedWebFetchRequest): Promise<WebFetchBackendOutcome> {
      return {
        ok: true,
        result: {
          final_url: "https://example.com/",
          status: 200,
          content_type: "text/plain",
          content: "",
          bytes_fetched: 0,
          truncated: false,
        },
      };
    },
  };
}

describe("WebFetchRegistry", () => {
  it("registers a backend and retrieves it by name", () => {
    const registry = new WebFetchRegistry();
    const backend = makeBackend("native-readability");
    registry.register(backend);
    expect(registry.get("native-readability")).toBe(backend);
  });

  it("returns undefined for an unregistered name", () => {
    const registry = new WebFetchRegistry();
    expect(registry.get("missing")).toBeUndefined();
  });

  it("throws on duplicate registration", () => {
    const registry = new WebFetchRegistry();
    registry.register(makeBackend("native-readability"));
    expect(() => registry.register(makeBackend("native-readability"))).toThrow(
      'Duplicate web_fetch backend registration: "native-readability"',
    );
  });

  it("select() returns the named backend", () => {
    const registry = new WebFetchRegistry();
    const backend = makeBackend("native-readability");
    registry.register(backend);
    expect(registry.select("native-readability")).toBe(backend);
  });

  it("select() throws with a useful message when the backend is unknown", () => {
    const registry = new WebFetchRegistry();
    registry.register(makeBackend("native-readability"));
    registry.register(makeBackend("jina"));
    expect(() => registry.select("firecrawl")).toThrow(
      /Unknown web_fetch backend: "firecrawl"\. Registered backends: jina, native-readability/,
    );
  });

  it("select() throws clearly when no backends are registered", () => {
    const registry = new WebFetchRegistry();
    expect(() => registry.select("native-readability")).toThrow(/Registered backends: \(none\)/);
  });

  it("listNames() returns sorted backend names", () => {
    const registry = new WebFetchRegistry();
    registry.register(makeBackend("jina"));
    registry.register(makeBackend("native-readability"));
    expect(registry.listNames()).toEqual(["jina", "native-readability"]);
  });
});
