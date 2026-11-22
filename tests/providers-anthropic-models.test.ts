import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AnthropicProvider } from "../src/providers/anthropic.js";

describe("AnthropicProvider.listModels", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let provider: AnthropicProvider;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    provider = new AnthropicProvider("sk-ant-test");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns models prefixed with 'anthropic/' from /v1/models", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [
            { id: "claude-sonnet-4-5-20250929", type: "model", display_name: "Sonnet 4.5" },
            { id: "claude-haiku-4-5", type: "model", display_name: "Haiku 4.5" },
          ],
          has_more: false,
        }),
    });

    const models = await provider.listModels();
    expect(models).toEqual([
      { id: "anthropic/claude-sonnet-4-5-20250929" },
      { id: "anthropic/claude-haiku-4-5" },
    ]);
  });

  it("sends x-api-key and anthropic-version headers", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], has_more: false }),
    });

    await provider.listModels();
    const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-test");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  it("hits the documented endpoint", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [], has_more: false }),
    });

    await provider.listModels();
    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/models\b/);
  });

  it("paginates via after_id when has_more is true", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            data: [{ id: "claude-a", type: "model" }],
            has_more: true,
            last_id: "claude-a",
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            data: [{ id: "claude-b", type: "model" }],
            has_more: false,
          }),
      });

    const models = await provider.listModels();
    expect(models.map((m) => m.id)).toEqual(["anthropic/claude-a", "anthropic/claude-b"]);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const secondUrl = (mockFetch.mock.calls[1] as [string])[0];
    expect(secondUrl).toContain("after_id=claude-a");
  });

  it("throws with status + body on a non-ok response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: () => Promise.resolve("invalid key"),
    });

    await expect(provider.listModels()).rejects.toThrow(/401.*invalid key/);
  });

  it("skips data entries missing an id", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [{ id: "valid-model", type: "model" }, { display_name: "Malformed" }],
          has_more: false,
        }),
    });

    const models = await provider.listModels();
    expect(models).toEqual([{ id: "anthropic/valid-model" }]);
  });

  it("does not populate modalities or contextTokens (Anthropic's API omits them)", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [{ id: "claude-opus-4-6", type: "model" }],
          has_more: false,
        }),
    });

    const [model] = await provider.listModels();
    expect(model!.modalities).toBeUndefined();
    expect(model!.contextTokens).toBeUndefined();
  });
});
