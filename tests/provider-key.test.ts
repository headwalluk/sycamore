import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  cleanKey,
  SET_KEY_OUTCOME,
  setProviderKey,
  withProviderKey,
} from "../src/cli/commands/provider-key.js";

/** Obviously fake keys: these tests never see a real one. */
const FAKE_KEY = "sk-ant-FAKE-test-key-0001";
const OTHER_FAKE_KEY = "sk-ant-FAKE-test-key-0002";

/** The real template, as `sycamore init` provisions it. */
const TEMPLATE = readFileSync(
  resolve(__dirname, "..", "templates", "sycamore-sample.toml"),
  "utf-8",
);

function apiKeyOf(text: string, provider: string): unknown {
  const raw = parseToml(text) as { providers?: Record<string, { api_key?: unknown }> };
  return raw.providers?.[provider]?.api_key;
}

describe("cleanKey", () => {
  it("drops the trailing newline a file or pipe adds", () => {
    expect(cleanKey(`${FAKE_KEY}\n`)).toBe(FAKE_KEY);
  });

  it("refuses an empty key", () => {
    expect(() => cleanKey("  \n")).toThrow("the key is empty");
  });

  it("refuses a key with a space in it, without repeating the key", () => {
    let message = "";
    try {
      cleanKey("sk-ant one two");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe("the key has a space, line break or control character in it");
    expect(message).not.toContain("sk-ant");
  });
});

describe("withProviderKey", () => {
  it("appends a table to the stock template and keeps every comment", () => {
    const { text, outcome } = withProviderKey(TEMPLATE, "anthropic", FAKE_KEY, false);

    expect(outcome).toBe(SET_KEY_OUTCOME.added);
    expect(apiKeyOf(text, "anthropic")).toBe(FAKE_KEY);
    expect(text.startsWith(TEMPLATE)).toBe(true);
    expect(text).toContain("# ── Added by `sycamore provider set-key` ──");
  });

  it("sets two providers one after the other", () => {
    const first = withProviderKey(TEMPLATE, "anthropic", FAKE_KEY, false).text;
    const second = withProviderKey(first, "openrouter", OTHER_FAKE_KEY, false).text;

    expect(apiKeyOf(second, "anthropic")).toBe(FAKE_KEY);
    expect(apiKeyOf(second, "openrouter")).toBe(OTHER_FAKE_KEY);
  });

  it("refuses to change a key that's set, without --replace", () => {
    const withKey = withProviderKey(TEMPLATE, "anthropic", FAKE_KEY, false).text;

    expect(() => withProviderKey(withKey, "anthropic", OTHER_FAKE_KEY, false)).toThrow(
      "[providers.anthropic] already has an api_key. Pass --replace to change it.",
    );
  });

  it("replaces just the api_key line with --replace", () => {
    const original =
      '# my notes\n[providers.anthropic]\n# keep this\napi_key = "old"\n\n[log]\nlevel = "info"\n';

    const { text, outcome } = withProviderKey(original, "anthropic", FAKE_KEY, true);

    expect(outcome).toBe(SET_KEY_OUTCOME.replaced);
    expect(text).toBe(
      `# my notes\n[providers.anthropic]\n# keep this\napi_key = "${FAKE_KEY}"\n\n[log]\nlevel = "info"\n`,
    );
  });

  it("adds the key under an existing table that has none", () => {
    const original = '[providers.openrouter]\n\n[log]\nlevel = "info"\n';

    const { text, outcome } = withProviderKey(original, "openrouter", FAKE_KEY, false);

    expect(outcome).toBe(SET_KEY_OUTCOME.added);
    expect(text).toBe(`[providers.openrouter]\napi_key = "${FAKE_KEY}"\n\n[log]\nlevel = "info"\n`);
  });

  it("doesn't touch an api_key in a later table", () => {
    const original = '[providers.anthropic]\n\n[tools.web_search.brave]\napi_key = "brave-fake"\n';

    const { text } = withProviderKey(original, "anthropic", FAKE_KEY, false);

    expect(apiKeyOf(text, "anthropic")).toBe(FAKE_KEY);
    const raw = parseToml(text) as { tools: { web_search: { brave: { api_key: string } } } };
    expect(raw.tools.web_search.brave.api_key).toBe("brave-fake");
  });

  it("refuses a layout it can't edit safely, and changes nothing", () => {
    const dotted = 'providers.anthropic.api_key = "old"\n';

    expect(() => withProviderKey(dotted, "anthropic", FAKE_KEY, true)).toThrow(
      /Edit sycamore.toml by hand/,
    );
  });

  it("refuses a file that doesn't parse as it is", () => {
    expect(() => withProviderKey("[log\n", "anthropic", FAKE_KEY, false)).toThrow(
      /doesn't parse as it is/,
    );
  });
});

describe("setProviderKey", () => {
  let dir: string;
  let tomlPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-provider-key-"));
    tomlPath = join(dir, "sycamore.toml");
    writeFileSync(tomlPath, TEMPLATE);
    chmodSync(tomlPath, 0o600);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes the key and keeps the file at mode 0600", () => {
    const outcome = setProviderKey({
      tomlPath,
      provider: "anthropic",
      keyInput: `${FAKE_KEY}\n`,
      replace: false,
    });

    expect(outcome).toBe(SET_KEY_OUTCOME.added);
    expect(apiKeyOf(readFileSync(tomlPath, "utf-8"), "anthropic")).toBe(FAKE_KEY);
    expect(statSync(tomlPath).mode & 0o777).toBe(0o600);
  });

  it("refuses a provider that isn't built in", () => {
    expect(() =>
      setProviderKey({ tomlPath, provider: "ollama", keyInput: FAKE_KEY, replace: false }),
    ).toThrow('"ollama" isn\'t a built-in provider. Choose one of: anthropic, openrouter.');
  });

  it("refuses a TOML that isn't mode 0600, and leaves it alone", () => {
    chmodSync(tomlPath, 0o644);

    expect(() =>
      setProviderKey({ tomlPath, provider: "anthropic", keyInput: FAKE_KEY, replace: false }),
    ).toThrow(/is mode 0644; it must be 0600/);
    expect(readFileSync(tomlPath, "utf-8")).toBe(TEMPLATE);
  });

  it("says to run init when there's no TOML yet", () => {
    rmSync(tomlPath);

    expect(() =>
      setProviderKey({ tomlPath, provider: "anthropic", keyInput: FAKE_KEY, replace: false }),
    ).toThrow(/Run `sycamore init` first/);
  });

  it("never puts the key in an error message", () => {
    setProviderKey({ tomlPath, provider: "anthropic", keyInput: FAKE_KEY, replace: false });

    let message = "";
    try {
      setProviderKey({ tomlPath, provider: "anthropic", keyInput: OTHER_FAKE_KEY, replace: false });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(FAKE_KEY);
    expect(message).not.toContain(OTHER_FAKE_KEY);
  });
});
