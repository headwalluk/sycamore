import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseTomlConfig,
  loadTomlConfig,
  parseLocalProviderConfigs,
  parseModelOverrides,
  clearTomlConfigCache,
  getProviderApiKey,
  assertTomlPermissions,
} from "../src/config/toml.js";

describe("parseTomlConfig", () => {
  it("parses an empty file into empty sections", () => {
    const result = parseTomlConfig("");
    expect(result.directories).toEqual({});
    expect(result.tools).toEqual({});
  });

  it("parses a [directories] section", () => {
    const toml = `
[directories]
helpers = "/opt/scripts"
data = "/mnt/data"
`;
    const result = parseTomlConfig(toml);
    expect(result.directories.helpers).toBe("/opt/scripts");
    expect(result.directories.data).toBe("/mnt/data");
  });

  it("parses a [tools] section with enabled array", () => {
    const toml = `
[tools]
enabled = ["shell_exec", "file_read", "web_fetch"]
`;
    const result = parseTomlConfig(toml);
    expect(result.tools.enabled).toEqual(["shell_exec", "file_read", "web_fetch"]);
  });

  it("parses per-tool settings", () => {
    const toml = `
[tools]
enabled = ["shell_exec"]

[tools.shell_exec]
timeout_seconds = 60
`;
    const result = parseTomlConfig(toml);
    expect(result.tools.enabled).toEqual(["shell_exec"]);
    const shellConfig = result.tools["shell_exec"] as { timeout_seconds: number };
    expect(shellConfig.timeout_seconds).toBe(60);
  });

  it("parses [tools.defaults] section", () => {
    const toml = `
[tools.defaults]
timeout_seconds = 45
`;
    const result = parseTomlConfig(toml);
    expect(result.tools.defaults?.timeout_seconds).toBe(45);
  });

  it("handles a fully populated config", () => {
    const toml = `
[directories]
sycamore = "/opt/agent"
helpers = "~/my-scripts"

[tools]
enabled = ["shell_exec", "web_fetch"]

[tools.defaults]
timeout_seconds = 30

[tools.shell_exec]
timeout_seconds = 120
`;
    const result = parseTomlConfig(toml);
    expect(result.directories.sycamore).toBe("/opt/agent");
    expect(result.directories.helpers).toBe("~/my-scripts");
    expect(result.tools.enabled).toEqual(["shell_exec", "web_fetch"]);
    expect(result.tools.defaults?.timeout_seconds).toBe(30);
  });

  it("ignores unknown top-level sections gracefully", () => {
    const toml = `
[something_future]
key = "value"

[tools]
enabled = ["shell_exec"]
`;
    const result = parseTomlConfig(toml);
    expect(result.tools.enabled).toEqual(["shell_exec"]);
    expect(result.directories).toEqual({});
  });

  it("throws on malformed TOML", () => {
    expect(() => parseTomlConfig("[invalid toml\nfoo =")).toThrow();
  });

  // ── Alias parsing ────────────────────────────────────────────────

  it("parses string-style aliases", () => {
    const toml = `
[aliases]
default = "chat"
chat = "anthropic/claude-sonnet-4-6"
`;
    const result = parseTomlConfig(toml);
    expect(result.aliases.default).toBe("chat");
    expect(result.aliases.chat).toBe("anthropic/claude-sonnet-4-6");
  });

  it("parses table-style aliases with parameters", () => {
    const toml = `
[aliases]
default = "chat"

[aliases.chat]
model = "anthropic/claude-sonnet-4-6"
temperature = 0.4
top_p = 0.95
`;
    const result = parseTomlConfig(toml);
    expect(result.aliases.default).toBe("chat");
    const chat = result.aliases.chat;
    expect(typeof chat).toBe("object");
    if (typeof chat === "object") {
      expect(chat.model).toBe("anthropic/claude-sonnet-4-6");
      expect(chat.temperature).toBe(0.4);
      expect(chat.topP).toBe(0.95);
    }
  });

  it("parses table-style alias with max_tokens", () => {
    const toml = `
[aliases.short]
model = "anthropic/claude-haiku-4-5"
max_tokens = 512
`;
    const result = parseTomlConfig(toml);
    const short = result.aliases.short;
    expect(typeof short).toBe("object");
    if (typeof short === "object") {
      expect(short.maxTokens).toBe(512);
    }
  });

  // ── Memory config ──────────────────────────────────────────────

  it("parses [memory] with nested subsections", () => {
    const toml = `
[memory]
strategy = "standard-2026-04"

[memory.consolidation]
model_alias = "fast"
temperature = 0.2
threshold_tokens = 8000
target_pct = 40
idle_timeout_minutes = 15

[memory.short_term]
max_age_hours = 48
max_size_kb = 64

[memory.long_term]
max_size_kb = 128

[memory.dream]
schedule = "0 3 * * *"
emergency_threshold_kb = 96
`;
    const result = parseTomlConfig(toml);
    expect(result.memory.strategy).toBe("standard-2026-04");
    expect(result.memory.consolidation?.model_alias).toBe("fast");
    expect(result.memory.consolidation?.temperature).toBe(0.2);
    expect(result.memory.consolidation?.threshold_tokens).toBe(8000);
    expect(result.memory.consolidation?.target_pct).toBe(40);
    expect(result.memory.consolidation?.idle_timeout_minutes).toBe(15);
    expect(result.memory.short_term?.max_age_hours).toBe(48);
    expect(result.memory.short_term?.max_size_kb).toBe(64);
    expect(result.memory.long_term?.max_size_kb).toBe(128);
    expect(result.memory.dream?.schedule).toBe("0 3 * * *");
    expect(result.memory.dream?.emergency_threshold_kb).toBe(96);
  });

  it("defaults memory subsections to undefined when absent", () => {
    const toml = `
[memory]
strategy = "standard-2026-04"
`;
    const result = parseTomlConfig(toml);
    expect(result.memory.strategy).toBe("standard-2026-04");
    expect(result.memory.consolidation).toBeUndefined();
    expect(result.memory.short_term).toBeUndefined();
    expect(result.memory.long_term).toBeUndefined();
    expect(result.memory.dream).toBeUndefined();
  });

  it("parses [memory.consolidation].threshold_pct when valid", () => {
    const toml = `
[memory.consolidation]
threshold_pct = 40
`;
    const result = parseTomlConfig(toml);
    expect(result.memory.consolidation?.threshold_pct).toBe(40);
  });

  it("throws on [memory.consolidation].threshold_pct <= 0", () => {
    const toml = `
[memory.consolidation]
threshold_pct = 0
`;
    expect(() => parseTomlConfig(toml)).toThrow(/threshold_pct must be a number in \(0, 100\]/);
  });

  it("throws on [memory.consolidation].threshold_pct > 100", () => {
    const toml = `
[memory.consolidation]
threshold_pct = 150
`;
    expect(() => parseTomlConfig(toml)).toThrow(/threshold_pct must be a number in \(0, 100\]/);
  });

  it("throws when [memory.consolidation].threshold_pct is not a number", () => {
    const toml = `
[memory.consolidation]
threshold_pct = "fourty"
`;
    expect(() => parseTomlConfig(toml)).toThrow(/threshold_pct must be a number in \(0, 100\]/);
  });

  it("parses memory with only some subsections present", () => {
    const toml = `
[memory]
strategy = "standard-2026-04"

[memory.consolidation]
model_alias = "fast"
`;
    const result = parseTomlConfig(toml);
    expect(result.memory.consolidation?.model_alias).toBe("fast");
    expect(result.memory.dream).toBeUndefined();
  });

  it("throws when a table-style alias is missing the model field", () => {
    const toml = `
[aliases.broken]
temperature = 0.4
`;
    expect(() => parseTomlConfig(toml)).toThrow('missing required "model" field');
  });
});

describe("loadTomlConfig", () => {
  it("returns empty defaults for a nonexistent file", () => {
    const result = loadTomlConfig("/tmp/nonexistent-sycamore-test-config.toml");
    expect(result.directories).toEqual({});
    expect(result.tools).toEqual({});
  });

  it("accepts the shipped templates/sycamore-sample.toml (M24.1)", () => {
    // The template is what gets copied into place on first run. A
    // parse failure here means an operator who upgrades Sycamore and
    // has their live file re-seeded from a bad template (shouldn't
    // normally happen — provision skips existing files — but matters
    // for fresh installs) would crash at startup. Validating the
    // shipped template in CI is the cheapest defence.
    const result = loadTomlConfig("templates/sycamore-sample.toml");
    // Every section in the template is commented out except `[backup] dir`
    // (M52: new installs can back up straight away), so the parsed result
    // is otherwise structurally empty.
    expect(result.agent).toEqual({});
    expect(result.tools).toEqual({});
    expect(result.directories).toEqual({});
    expect(result.scheduler).toEqual({});
    expect(result.memory).toEqual({});
    expect(result.tasks).toEqual({});
    expect(result.capture).toEqual({});
    expect(result.gateways).toEqual({});
    expect(result.aliases).toEqual({});
    expect(result.secrets).toEqual({});
    expect(result.backup).toEqual({ dir: "~/backups" });
  });
});

describe("parseTomlConfig — [secrets]", () => {
  it("returns empty secrets when the section is absent", () => {
    const result = parseTomlConfig("");
    expect(result.secrets).toEqual({});
  });

  it("parses a [secrets] section with backend + file", () => {
    const toml = `
[secrets]
backend = "encrypted-file"
file = "~/.sycamore/secrets.enc"
`;
    const result = parseTomlConfig(toml);
    expect(result.secrets.backend).toBe("encrypted-file");
    expect(result.secrets.file).toBe("~/.sycamore/secrets.enc");
  });

  it("throws when [secrets].backend is not a string", () => {
    const toml = `
[secrets]
backend = 42
`;
    expect(() => parseTomlConfig(toml)).toThrow(/\[secrets\].backend must be a string/);
  });

  it("throws when [secrets].file is not a string", () => {
    const toml = `
[secrets]
file = 42
`;
    expect(() => parseTomlConfig(toml)).toThrow(/\[secrets\].file must be a string/);
  });
});

describe("parseLocalProviderConfigs", () => {
  it("returns an empty array when no providers are configured", () => {
    expect(parseLocalProviderConfigs({})).toEqual([]);
  });

  it("parses a single [providers.<name>] section", () => {
    const raw = {
      cortex: {
        base_url: "http://cortex.local:8000",
        protocol: "ollama-native",
      },
    };
    expect(parseLocalProviderConfigs(raw)).toEqual([
      { name: "cortex", baseUrl: "http://cortex.local:8000", protocol: "ollama-native" },
    ]);
  });

  it("defaults protocol to undefined (caller supplies the default)", () => {
    const raw = { cortex: { base_url: "http://cortex.local:8000" } };
    const result = parseLocalProviderConfigs(raw);
    expect(result).toHaveLength(1);
    expect(result[0]!.protocol).toBeUndefined();
  });

  it("parses an optional api_key field", () => {
    const raw = {
      cortex: {
        base_url: "http://cortex.local:8000",
        api_key: "sk-local-test",
      },
    };
    const result = parseLocalProviderConfigs(raw);
    expect(result[0]!.apiKey).toBe("sk-local-test");
  });

  it("handles multiple providers", () => {
    const raw = {
      cortex: { base_url: "http://cortex.local:8000", protocol: "ollama-native" },
      engram: { base_url: "http://engram.local:8000" },
    };
    const result = parseLocalProviderConfigs(raw);
    expect(result.map((p) => p.name).sort()).toEqual(["cortex", "engram"]);
  });

  it("skips reserved built-in provider names silently", () => {
    const raw = {
      anthropic: { base_url: "http://should.not.register" },
      openrouter: { base_url: "http://should.not.register" },
      cortex: { base_url: "http://cortex.local:8000" },
    };
    const result = parseLocalProviderConfigs(raw);
    expect(result.map((p) => p.name)).toEqual(["cortex"]);
  });

  it("accepts a caller-supplied reserved-names list", () => {
    const raw = { cortex: { base_url: "http://cortex.local:8000" } };
    expect(parseLocalProviderConfigs(raw, ["cortex"])).toEqual([]);
  });

  it("skips sections that have no base_url (nested-only, future M28.3 overrides)", () => {
    // [providers.cortex.models."qwen:1.5b"] → parsed by smol-toml as
    // { cortex: { models: { "qwen:1.5b": { context_tokens: 32768 } } } }.
    // Those aren't provider declarations; they're model overrides. The
    // parser must not treat them as such and must not throw.
    const raw = {
      cortex: {
        models: { "qwen:1.5b": { context_tokens: 32768 } },
      },
    };
    expect(parseLocalProviderConfigs(raw)).toEqual([]);
  });

  it("throws when base_url is present but not a string", () => {
    const raw = { cortex: { base_url: 1234 } };
    expect(() => parseLocalProviderConfigs(raw)).toThrow(/base_url must be a string/);
  });

  it("throws on an invalid protocol value", () => {
    const raw = {
      cortex: { base_url: "http://cortex.local:8000", protocol: "something-weird" },
    };
    expect(() => parseLocalProviderConfigs(raw)).toThrow(
      /protocol must be "ollama-native" or "openai"/,
    );
  });

  it("throws when api_key is present but not a string", () => {
    const raw = { cortex: { base_url: "http://cortex.local:8000", api_key: 42 } };
    expect(() => parseLocalProviderConfigs(raw)).toThrow(/api_key must be a string/);
  });

  it("throws when the section is a scalar instead of a table", () => {
    const raw = { cortex: "http://cortex.local:8000" };
    expect(() => parseLocalProviderConfigs(raw)).toThrow(/must be a table/);
  });
});

describe("parseModelOverrides", () => {
  it("returns an empty map when there are no overrides", () => {
    expect(parseModelOverrides({})).toEqual({});
  });

  it("extracts overrides from a [providers.<name>.models.<id>] section", () => {
    const raw = {
      cortex: {
        base_url: "http://cortex.local:8000",
        models: {
          "qwen2.5:3b": { context_tokens: 32768, modalities: "text" },
        },
      },
    };
    expect(parseModelOverrides(raw)).toEqual({
      "cortex/qwen2.5:3b": { contextTokens: 32768, modalities: "text" },
    });
  });

  it("keys by full provider/model id across multiple providers", () => {
    const raw = {
      cortex: {
        base_url: "http://cortex.local:8000",
        models: {
          "qwen:1.5b": { context_tokens: 16384 },
        },
      },
      anthropic: {
        models: {
          "claude-opus-4-6": { modalities: "text+image" },
        },
      },
    };
    const result = parseModelOverrides(raw);
    expect(result["cortex/qwen:1.5b"]).toEqual({ contextTokens: 16384 });
    expect(result["anthropic/claude-opus-4-6"]).toEqual({ modalities: "text+image" });
  });

  it("accepts partial overrides (only one of the fields set)", () => {
    const raw = {
      cortex: {
        models: {
          "llama3.2:3b": { context_tokens: 8000 },
          "qwen:1.5b": { modalities: "text" },
        },
      },
    };
    const result = parseModelOverrides(raw);
    expect(result["cortex/llama3.2:3b"]).toEqual({ contextTokens: 8000 });
    expect(result["cortex/qwen:1.5b"]).toEqual({ modalities: "text" });
  });

  it("skips providers that have no models subsection", () => {
    const raw = {
      cortex: { base_url: "http://cortex.local:8000" },
    };
    expect(parseModelOverrides(raw)).toEqual({});
  });

  it("does NOT skip reserved provider names (unlike parseLocalProviderConfigs)", () => {
    const raw = {
      anthropic: { models: { "claude-haiku-4-5": { context_tokens: 200000 } } },
    };
    expect(parseModelOverrides(raw)).toEqual({
      "anthropic/claude-haiku-4-5": { contextTokens: 200000 },
    });
  });

  it("throws on a non-positive-integer context_tokens", () => {
    const raw = {
      cortex: { models: { "m:1": { context_tokens: -1 } } },
    };
    expect(() => parseModelOverrides(raw)).toThrow(/context_tokens must be a positive integer/);
  });

  it("throws on a non-integer context_tokens", () => {
    const raw = {
      cortex: { models: { "m:1": { context_tokens: 1.5 } } },
    };
    expect(() => parseModelOverrides(raw)).toThrow(/context_tokens must be a positive integer/);
  });

  it("throws on an invalid modalities value", () => {
    const raw = {
      cortex: { models: { "m:1": { modalities: "text+video" } } },
    };
    expect(() => parseModelOverrides(raw)).toThrow(/modalities must be one of/);
  });

  it("accepts every modality variant in the ModelModalities union", () => {
    const raw = {
      cortex: {
        models: {
          "a:1": { modalities: "text" },
          "b:1": { modalities: "text+image" },
          "c:1": { modalities: "text+image+audio" },
          "d:1": { modalities: "text+audio" },
        },
      },
    };
    const result = parseModelOverrides(raw);
    expect(result["cortex/a:1"]).toEqual({ modalities: "text" });
    expect(result["cortex/b:1"]).toEqual({ modalities: "text+image" });
    expect(result["cortex/c:1"]).toEqual({ modalities: "text+image+audio" });
    expect(result["cortex/d:1"]).toEqual({ modalities: "text+audio" });
  });

  it("throws when a model section is a scalar instead of a table", () => {
    const raw = {
      cortex: { models: { "m:1": "not-a-table" } },
    };
    expect(() => parseModelOverrides(raw)).toThrow(/must be a table/);
  });
});

describe("loadTomlConfig memoisation", () => {
  let tmpRoot: string;

  afterEach(() => {
    clearTomlConfigCache();
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("returns the same object reference for repeat loads of the same path", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-cache-"));
    const filePath = join(tmpRoot, "sycamore.toml");
    writeFileSync(filePath, `[memory]\nstrategy = "standard-2026-04"\n`);

    const first = loadTomlConfig(filePath);
    const second = loadTomlConfig(filePath);
    expect(second).toBe(first); // identity equality — cached
  });

  it("memoises the not-found case too", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-cache-"));
    const filePath = join(tmpRoot, "does-not-exist.toml");

    const first = loadTomlConfig(filePath);
    const second = loadTomlConfig(filePath);
    expect(second).toBe(first);
    // Both calls returned the empty-config default.
    expect(first.directories).toEqual({});
  });

  it("caches per path — different paths are independent", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-cache-"));
    const pathA = join(tmpRoot, "a.toml");
    const pathB = join(tmpRoot, "b.toml");
    writeFileSync(pathA, `[memory]\nstrategy = "a-strategy"\n`);
    writeFileSync(pathB, `[memory]\nstrategy = "b-strategy"\n`);

    const a = loadTomlConfig(pathA);
    const b = loadTomlConfig(pathB);
    expect(a.memory.strategy).toBe("a-strategy");
    expect(b.memory.strategy).toBe("b-strategy");
    expect(a).not.toBe(b);
  });

  it("clearTomlConfigCache forces a fresh parse", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-cache-"));
    const filePath = join(tmpRoot, "sycamore.toml");
    writeFileSync(filePath, `[memory]\nstrategy = "v1"\n`);

    const first = loadTomlConfig(filePath);
    expect(first.memory.strategy).toBe("v1");

    // Edit the file on disk. Without clear, we'd still get "v1".
    writeFileSync(filePath, `[memory]\nstrategy = "v2"\n`);
    const stillCached = loadTomlConfig(filePath);
    expect(stillCached.memory.strategy).toBe("v1");

    clearTomlConfigCache();
    const refreshed = loadTomlConfig(filePath);
    expect(refreshed.memory.strategy).toBe("v2");
  });
});

describe("parseTomlConfig — [http]", () => {
  it("returns empty http when the section is absent", () => {
    const result = parseTomlConfig("");
    expect(result.http).toEqual({});
  });

  it("parses host and port", () => {
    const result = parseTomlConfig(`[http]\nhost = "0.0.0.0"\nport = 8080\n`);
    expect(result.http).toEqual({ host: "0.0.0.0", port: 8080 });
  });

  it("parses enabled", () => {
    const result = parseTomlConfig(`[http]\nenabled = true\n`);
    expect(result.http).toEqual({ enabled: true });
  });

  it("rejects a non-boolean enabled", () => {
    expect(() => parseTomlConfig(`[http]\nenabled = "yes"\n`)).toThrow(
      /\[http\]\.enabled must be a boolean/,
    );
  });

  it("rejects a non-string host", () => {
    expect(() => parseTomlConfig(`[http]\nhost = 1234\n`)).toThrow(
      /\[http\]\.host must be a string/,
    );
  });

  it("rejects a port outside the TCP range", () => {
    expect(() => parseTomlConfig(`[http]\nport = 70000\n`)).toThrow(
      /\[http\]\.port must be an integer between 1 and 65535/,
    );
  });

  it("rejects a non-integer port", () => {
    expect(() => parseTomlConfig(`[http]\nport = 3000.5\n`)).toThrow(
      /\[http\]\.port must be an integer between 1 and 65535/,
    );
  });
});

describe("parseTomlConfig — [chat].max_tool_rounds", () => {
  it("is undefined when unset (falls back to the dispatch default downstream)", () => {
    expect(parseTomlConfig("").chat.max_tool_rounds).toBeUndefined();
  });

  it("parses a positive integer", () => {
    expect(parseTomlConfig(`[chat]\nmax_tool_rounds = 30\n`).chat.max_tool_rounds).toBe(30);
  });

  it("rejects zero", () => {
    expect(() => parseTomlConfig(`[chat]\nmax_tool_rounds = 0\n`)).toThrow(
      /\[chat\]\.max_tool_rounds must be a positive whole number/,
    );
  });

  it("rejects a non-integer", () => {
    expect(() => parseTomlConfig(`[chat]\nmax_tool_rounds = 30.5\n`)).toThrow(
      /\[chat\]\.max_tool_rounds must be a positive whole number/,
    );
  });

  it("rejects a non-number", () => {
    expect(() => parseTomlConfig(`[chat]\nmax_tool_rounds = "lots"\n`)).toThrow(
      /\[chat\]\.max_tool_rounds must be a positive whole number/,
    );
  });
});

describe("parseTomlConfig — [chat].since_previous_minutes (M53)", () => {
  it("is undefined when unset (the 60-minute default applies downstream)", () => {
    expect(parseTomlConfig("").chat.since_previous_minutes).toBeUndefined();
  });

  it("parses a positive integer", () => {
    const toml = `[chat]\nsince_previous_minutes = 30\n`;
    expect(parseTomlConfig(toml).chat.since_previous_minutes).toBe(30);
  });

  it("rejects zero, a fraction and a string", () => {
    for (const value of ["0", "1.5", '"an hour"']) {
      expect(() => parseTomlConfig(`[chat]\nsince_previous_minutes = ${value}\n`)).toThrow(
        /\[chat\] since_previous_minutes must be a positive integer/,
      );
    }
  });
});

describe("parseTomlConfig — [database]", () => {
  it("returns empty database when the section is absent", () => {
    const result = parseTomlConfig("");
    expect(result.database).toEqual({});
  });

  it("parses client / file / connection", () => {
    const result = parseTomlConfig(
      `[database]\nclient = "pg"\nconnection = "postgres://x"\nfile = "/tmp/y"\n`,
    );
    expect(result.database).toEqual({
      client: "pg",
      connection: "postgres://x",
      file: "/tmp/y",
    });
  });

  it("rejects an unknown client", () => {
    expect(() => parseTomlConfig(`[database]\nclient = "redis"\n`)).toThrow(
      /\[database\]\.client must be one of/,
    );
  });

  it("rejects a non-string connection", () => {
    expect(() => parseTomlConfig(`[database]\nconnection = 42\n`)).toThrow(
      /\[database\]\.connection must be a string/,
    );
  });
});

describe("parseTomlConfig — [log]", () => {
  it("returns empty log when the section is absent", () => {
    const result = parseTomlConfig("");
    expect(result.log).toEqual({});
  });

  it("parses level and startup_summary", () => {
    const result = parseTomlConfig(`[log]\nlevel = "debug"\nstartup_summary = false\n`);
    expect(result.log).toEqual({ level: "debug", startup_summary: false });
  });

  it("rejects an unknown level", () => {
    expect(() => parseTomlConfig(`[log]\nlevel = "verbose"\n`)).toThrow(
      /\[log\]\.level must be one of/,
    );
  });

  it("rejects a non-boolean startup_summary", () => {
    expect(() => parseTomlConfig(`[log]\nstartup_summary = "yes"\n`)).toThrow(
      /\[log\]\.startup_summary must be a boolean/,
    );
  });
});

describe("parseTomlConfig — [secrets].passphrase", () => {
  it("parses passphrase alongside backend / file", () => {
    const result = parseTomlConfig(
      `[secrets]\nbackend = "encrypted-file"\npassphrase = "swordfish"\n`,
    );
    expect(result.secrets).toEqual({ backend: "encrypted-file", passphrase: "swordfish" });
  });

  it("rejects a non-string passphrase", () => {
    expect(() => parseTomlConfig(`[secrets]\npassphrase = 42\n`)).toThrow(
      /\[secrets\]\.passphrase must be a string/,
    );
  });
});

describe("getProviderApiKey", () => {
  it("returns undefined when the named provider section is absent", () => {
    const result = parseTomlConfig("");
    expect(getProviderApiKey(result.providers, "anthropic")).toBeUndefined();
  });

  it("returns undefined when the api_key field is absent", () => {
    const result = parseTomlConfig(`[providers.anthropic]\n`);
    expect(getProviderApiKey(result.providers, "anthropic")).toBeUndefined();
  });

  it("returns the api_key string when set", () => {
    const result = parseTomlConfig(`[providers.anthropic]\napi_key = "sk-ant-test"\n`);
    expect(getProviderApiKey(result.providers, "anthropic")).toBe("sk-ant-test");
  });

  it("works for the openrouter built-in too", () => {
    const result = parseTomlConfig(`[providers.openrouter]\napi_key = "sk-or-test"\n`);
    expect(getProviderApiKey(result.providers, "openrouter")).toBe("sk-or-test");
  });

  it("throws when api_key is set but isn't a string", () => {
    const result = parseTomlConfig(`[providers.anthropic]\napi_key = 42\n`);
    expect(() => getProviderApiKey(result.providers, "anthropic")).toThrow(
      /\[providers\.anthropic\]\.api_key must be a string/,
    );
  });
});

describe("assertTomlPermissions", () => {
  let tmpRoot: string;

  afterEach(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("returns silently when the file does not exist", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-perm-"));
    expect(() => assertTomlPermissions(join(tmpRoot, "missing.toml"))).not.toThrow();
  });

  it("returns silently when the file is mode 0600", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-perm-"));
    const filePath = join(tmpRoot, "sycamore.toml");
    writeFileSync(filePath, `[memory]\nstrategy = "x"\n`);
    chmodSync(filePath, 0o600);
    expect(() => assertTomlPermissions(filePath)).not.toThrow();
  });

  it("returns silently when the file is mode 0400 (read-only)", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-perm-"));
    const filePath = join(tmpRoot, "sycamore.toml");
    writeFileSync(filePath, `[memory]\nstrategy = "x"\n`);
    chmodSync(filePath, 0o400);
    expect(() => assertTomlPermissions(filePath)).not.toThrow();
  });

  it("throws a descriptive FATAL on world-readable mode 0644", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-perm-"));
    const filePath = join(tmpRoot, "sycamore.toml");
    writeFileSync(filePath, `[memory]\nstrategy = "x"\n`);
    chmodSync(filePath, 0o644);
    expect(() => assertTomlPermissions(filePath)).toThrow(/FATAL.*unsafe file permissions/s);
  });

  it("throws on group-readable mode 0640", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-perm-"));
    const filePath = join(tmpRoot, "sycamore.toml");
    writeFileSync(filePath, `[memory]\nstrategy = "x"\n`);
    chmodSync(filePath, 0o640);
    expect(() => assertTomlPermissions(filePath)).toThrow(/Mode:\s+0640/);
  });

  it("includes the chmod hint in the error message", () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "sycamore-toml-perm-"));
    const filePath = join(tmpRoot, "sycamore.toml");
    writeFileSync(filePath, `[memory]\nstrategy = "x"\n`);
    chmodSync(filePath, 0o644);
    expect(() => assertTomlPermissions(filePath)).toThrow(new RegExp(`chmod 0600 ${filePath}`));
  });
});

describe("parseTomlConfig — [gateways.chat] (M33.8)", () => {
  it("returns gateways.chat unset when the section is absent", () => {
    const result = parseTomlConfig("");
    expect(result.gateways).toEqual({});
  });

  it("parses inbound_media_paths as an array of strings", () => {
    const toml = `
[gateways.chat]
inbound_media_paths = ["~/Pictures/", "~/Documents/", "/var/sycamore/shared/"]
`;
    const result = parseTomlConfig(toml);
    expect(result.gateways.chat?.inbound_media_paths).toEqual([
      "~/Pictures/",
      "~/Documents/",
      "/var/sycamore/shared/",
    ]);
  });

  it('accepts the ["/"] escape hatch (unrestricted)', () => {
    const toml = `
[gateways.chat]
inbound_media_paths = ["/"]
`;
    const result = parseTomlConfig(toml);
    expect(result.gateways.chat?.inbound_media_paths).toEqual(["/"]);
  });

  it("accepts an empty array (auto-attach disabled)", () => {
    const toml = `
[gateways.chat]
inbound_media_paths = []
`;
    const result = parseTomlConfig(toml);
    expect(result.gateways.chat?.inbound_media_paths).toEqual([]);
  });

  it("throws when inbound_media_paths is not an array", () => {
    const toml = `
[gateways.chat]
inbound_media_paths = "~/Pictures/"
`;
    expect(() => parseTomlConfig(toml)).toThrow(/must be an array of strings/);
  });

  it("throws when inbound_media_paths contains a non-string", () => {
    const toml = `
[gateways.chat]
inbound_media_paths = ["~/Pictures/", 42]
`;
    expect(() => parseTomlConfig(toml)).toThrow(/entries must be strings/);
  });

  it("refuses to start when a [gateways.whatsapp] section is still present", () => {
    const toml = `
[gateways.whatsapp]
enabled = true

[gateways.chat]
inbound_media_paths = ["~/Pictures/"]
`;
    expect(() => parseTomlConfig(toml)).toThrow(/WhatsApp support has been removed/);
  });

  it("refuses a lone [gateways.whatsapp.inter_agent] table too", () => {
    const toml = `
[gateways.whatsapp.inter_agent]
max_auto_replies = 5
`;
    expect(() => parseTomlConfig(toml)).toThrow(/Delete the \[gateways\.whatsapp\] section/);
  });
});

describe("parseTomlConfig [mcp]", () => {
  it("defaults to an empty server list when the section is absent", () => {
    const result = parseTomlConfig("");
    expect(result.mcp).toEqual({ servers: [] });
  });

  it("parses servers and defaults enabled to true", () => {
    const toml = `
[[mcp.servers]]
name = "larkspur"
url = "https://api.larkspur.example/mcp"
`;
    const result = parseTomlConfig(toml);
    expect(result.mcp.servers).toEqual([
      { name: "larkspur", url: "https://api.larkspur.example/mcp", enabled: true },
    ]);
  });

  it("honours an explicit enabled = false", () => {
    const toml = `
[[mcp.servers]]
name = "vt"
url = "https://api.larkspur.example/mcp"
enabled = false
`;
    expect(parseTomlConfig(toml).mcp.servers[0].enabled).toBe(false);
  });

  it("parses the interval and timeout overrides", () => {
    const toml = `
[mcp]
health_check_interval_seconds = 120
request_timeout_seconds = 10
`;
    const result = parseTomlConfig(toml);
    expect(result.mcp.health_check_interval_seconds).toBe(120);
    expect(result.mcp.request_timeout_seconds).toBe(10);
  });

  it("throws when a server has no url", () => {
    const toml = `
[[mcp.servers]]
name = "broken"
`;
    expect(() => parseTomlConfig(toml)).toThrow(/requires an http\(s\) 'url'/);
  });

  it("throws on a non-http url", () => {
    const toml = `
[[mcp.servers]]
name = "broken"
url = "ftp://example.com/mcp"
`;
    expect(() => parseTomlConfig(toml)).toThrow(/requires an http\(s\) 'url'/);
  });

  it("throws on duplicate server names", () => {
    const toml = `
[[mcp.servers]]
name = "dup"
url = "https://a.example.com/mcp"

[[mcp.servers]]
name = "dup"
url = "https://b.example.com/mcp"
`;
    expect(() => parseTomlConfig(toml)).toThrow(/duplicate server name "dup"/);
  });

  it("throws when health_check_interval_seconds is below the minimum", () => {
    const toml = `
[mcp]
health_check_interval_seconds = 30
`;
    expect(() => parseTomlConfig(toml)).toThrow(
      /health_check_interval_seconds must be an integer >= 60/,
    );
  });

  it("throws when request_timeout_seconds is below the minimum", () => {
    const toml = `
[mcp]
request_timeout_seconds = 0
`;
    expect(() => parseTomlConfig(toml)).toThrow(/request_timeout_seconds must be an integer >= 1/);
  });
});

describe("parseTomlConfig [activity]", () => {
  it("defaults activity to empty when the section is absent", () => {
    expect(parseTomlConfig("").activity).toEqual({});
  });

  it("parses the [activity] hook + [activity.mqtt] sections", () => {
    const toml = `
[activity]
hook = "/home/zee/bin/leds.sh"
hook_timeout_ms = 2000

[activity.mqtt]
broker_url = "mqtt://127.0.0.1:1883"
topic_prefix = "sycamore/zee"
qos = 1
`;
    const result = parseTomlConfig(toml);
    expect(result.activity.hook).toBe("/home/zee/bin/leds.sh");
    expect(result.activity.hook_timeout_ms).toBe(2000);
    expect(result.activity.mqtt).toMatchObject({
      broker_url: "mqtt://127.0.0.1:1883",
      topic_prefix: "sycamore/zee",
      qos: 1,
    });
  });

  it("throws when activity.hook is not a string", () => {
    expect(() => parseTomlConfig(`[activity]\nhook = 42\n`)).toThrow(
      /hook must be a non-empty string/,
    );
  });

  it("throws when activity.hook_timeout_ms is below the minimum", () => {
    expect(() => parseTomlConfig(`[activity]\nhook_timeout_ms = 0\n`)).toThrow(
      /hook_timeout_ms must be an integer >= 1/,
    );
  });

  it("throws when activity.mqtt.qos is not 0, 1, or 2", () => {
    expect(() => parseTomlConfig(`[activity.mqtt]\nqos = 3\n`)).toThrow(/qos must be 0, 1, or 2/);
  });
});

describe("parseTomlConfig — [context_toc]", () => {
  it("returns an empty section when absent", () => {
    const result = parseTomlConfig("");
    expect(result.context_toc).toEqual({});
  });

  it("parses dirs and max_tokens_per_toc", () => {
    const toml = `[context_toc]\ndirs = ["~/Projects", "~/Notes"]\nmax_tokens_per_toc = 1500\n`;
    const result = parseTomlConfig(toml);
    expect(result.context_toc).toEqual({
      dirs: ["~/Projects", "~/Notes"],
      max_tokens_per_toc: 1500,
    });
  });

  it("rejects dirs that is not an array of strings", () => {
    expect(() => parseTomlConfig(`[context_toc]\ndirs = "not-a-list"\n`)).toThrow(
      /\[context_toc\] dirs must be an array of strings/,
    );
    expect(() => parseTomlConfig(`[context_toc]\ndirs = [1, 2]\n`)).toThrow(
      /\[context_toc\] dirs must be an array of strings/,
    );
  });

  it("rejects a non-positive-integer max_tokens_per_toc", () => {
    expect(() => parseTomlConfig(`[context_toc]\nmax_tokens_per_toc = 0\n`)).toThrow(
      /\[context_toc\] max_tokens_per_toc must be a positive integer/,
    );
    expect(() => parseTomlConfig(`[context_toc]\nmax_tokens_per_toc = 1.5\n`)).toThrow(
      /\[context_toc\] max_tokens_per_toc must be a positive integer/,
    );
  });
});

describe("parseTomlConfig — [profile]", () => {
  it("returns an empty profile when the section is absent", () => {
    expect(parseTomlConfig("").profile).toEqual({});
  });

  it("parses every field and trims the text ones", () => {
    const toml = `
[profile]
display_name = "  Zee  "
tagline = "Headwall operations and accounts"
accent_color = "#2E7D32"
avatar = "avatar.png"
`;
    expect(parseTomlConfig(toml).profile).toEqual({
      display_name: "Zee",
      tagline: "Headwall operations and accounts",
      accent_color: "#2E7D32",
      avatar: "avatar.png",
    });
  });

  it("rejects an unknown key so a typo can't silently drop a field", () => {
    expect(() => parseTomlConfig(`[profile]\navatr = "avatar.png"\n`)).toThrow(
      /\[profile\] has unknown key\(s\): avatr/,
    );
  });

  it("rejects a display_name over 64 characters", () => {
    const longName = "x".repeat(65);
    expect(() => parseTomlConfig(`[profile]\ndisplay_name = "${longName}"\n`)).toThrow(
      /\[profile\]\.display_name must be at most 64 characters, got 65/,
    );
  });

  it("rejects a tagline over 120 characters", () => {
    const longTagline = "x".repeat(121);
    expect(() => parseTomlConfig(`[profile]\ntagline = "${longTagline}"\n`)).toThrow(
      /\[profile\]\.tagline must be at most 120 characters/,
    );
  });

  it("rejects a tagline that spans more than one line", () => {
    expect(() => parseTomlConfig(`[profile]\ntagline = "line one\\nline two"\n`)).toThrow(
      /\[profile\]\.tagline must be a single line/,
    );
  });

  it("rejects an empty display_name rather than sending it", () => {
    expect(() => parseTomlConfig(`[profile]\ndisplay_name = "   "\n`)).toThrow(
      /\[profile\]\.display_name must not be empty/,
    );
  });

  it("rejects accent colours that aren't exactly #RRGGBB", () => {
    for (const bad of ["green", "#2E7D3", "#2E7D32FF", "2E7D32", "rgb(0,0,0)"]) {
      expect(() => parseTomlConfig(`[profile]\naccent_color = "${bad}"\n`)).toThrow(
        /\[profile\]\.accent_color must be "#" followed by six hex digits/,
      );
    }
  });

  it("rejects an empty avatar path", () => {
    expect(() => parseTomlConfig(`[profile]\navatar = ""\n`)).toThrow(
      /\[profile\]\.avatar must be a non-empty path/,
    );
  });
});

describe("parseTomlConfig — captures housekeeping", () => {
  it("accepts captures as a housekeeping target and a retention in hours", () => {
    const result = parseTomlConfig(
      `[housekeeping]\ntargets = ["captures"]\ncapture_retention_hours = 72\n`,
    );
    expect(result.housekeeping.targets).toEqual(["captures"]);
    expect(result.housekeeping.capture_retention_hours).toBe(72);
  });

  it("rejects a negative capture retention", () => {
    expect(() => parseTomlConfig(`[housekeeping]\ncapture_retention_hours = -1\n`)).toThrow(
      /capture_retention_hours must be a non-negative integer/,
    );
  });
});

describe("parseTomlConfig — [monologue]", () => {
  it("returns an empty section when absent", () => {
    expect(parseTomlConfig("").monologue).toEqual({});
  });

  it("parses the switch and every cap", () => {
    const toml =
      "[monologue]\nenabled = true\nnote_max_tokens = 60\n" +
      "notes_per_conversation_per_day = 3\nmax_pending_notes = 20\n";
    expect(parseTomlConfig(toml).monologue).toEqual({
      enabled: true,
      note_max_tokens: 60,
      notes_per_conversation_per_day: 3,
      max_pending_notes: 20,
    });
  });

  it("rejects a non-boolean enabled", () => {
    expect(() => parseTomlConfig(`[monologue]\nenabled = "yes"\n`)).toThrow(
      /\[monologue\] enabled must be a boolean/,
    );
  });

  it("rejects a cap that isn't a positive integer", () => {
    expect(() => parseTomlConfig(`[monologue]\nnote_max_tokens = 0\n`)).toThrow(
      /\[monologue\] note_max_tokens must be a positive integer/,
    );
    expect(() => parseTomlConfig(`[monologue]\nmax_pending_notes = 2.5\n`)).toThrow(
      /\[monologue\] max_pending_notes must be a positive integer/,
    );
  });

  it("parses [chat] show_monologue_conversations and rejects a non-boolean", () => {
    expect(
      parseTomlConfig("[chat]\nshow_monologue_conversations = true\n").chat
        .show_monologue_conversations,
    ).toBe(true);
    expect(() => parseTomlConfig(`[chat]\nshow_monologue_conversations = "yes"\n`)).toThrow(
      /\[chat\] show_monologue_conversations must be a boolean/,
    );
  });
});

describe("parseTomlConfig — [housekeeping] self_notes (M50)", () => {
  it("accepts the self_notes target and its retention", () => {
    const toml = `[housekeeping]\ntargets = ["self_notes"]\nself_notes_retention_days = 7\n`;
    const result = parseTomlConfig(toml).housekeeping;
    expect(result.targets).toEqual(["self_notes"]);
    expect(result.self_notes_retention_days).toBe(7);
  });

  it("rejects a negative retention", () => {
    expect(() => parseTomlConfig(`[housekeeping]\nself_notes_retention_days = -1\n`)).toThrow(
      /self_notes_retention_days must be a non-negative integer/,
    );
  });
});

describe("parseTomlConfig — [chat].operators", () => {
  it("is undefined when unset", () => {
    expect(parseTomlConfig("").chat.operators).toBeUndefined();
  });

  it("parses a list of logins", () => {
    expect(parseTomlConfig(`[chat]\noperators = ["paul", "sam"]\n`).chat.operators).toEqual([
      "paul",
      "sam",
    ]);
  });

  it("accepts an empty list", () => {
    expect(parseTomlConfig(`[chat]\noperators = []\n`).chat.operators).toEqual([]);
  });

  it("rejects a bare string or a blank login", () => {
    expect(() => parseTomlConfig(`[chat]\noperators = "paul"\n`)).toThrow(/\[chat\] operators/);
    expect(() => parseTomlConfig(`[chat]\noperators = ["paul", " "]\n`)).toThrow(
      /\[chat\] operators/,
    );
  });
});

describe("parseTomlConfig — operational limits fail at startup", () => {
  it.each([
    ["[scheduler]\nmax_concurrent_runs = 0", /\[scheduler\] max_concurrent_runs/],
    ["[scheduler]\nfallback_tick_seconds = -1", /\[scheduler\] fallback_tick_seconds/],
    ["[scheduler]\nfallback_tick_seconds = 2.5", /\[scheduler\] fallback_tick_seconds/],
    ["[scheduler]\nfallback_tick_seconds = 99999999", /\[scheduler\] fallback_tick_seconds/],
    ['[scheduler]\ntrigger_retry_limit = "3"', /\[scheduler\] trigger_retry_limit/],
    ["[scheduler]\nshutdown_grace_seconds = -5", /\[scheduler\] shutdown_grace_seconds/],
    ['[tools]\nenabled = "shell_exec"', /\[tools\] enabled/],
    ["[tools.defaults]\ntimeout_seconds = 0", /\[tools.defaults\] timeout_seconds/],
    ["[directories]\nprojects = 42", /\[directories\] projects/],
    ["[memory.consolidation]\nmin_keep_turns = -1", /\[memory.consolidation\] min_keep_turns/],
    ["[memory.consolidation]\nthreshold_tokens = 0", /\[memory.consolidation\] threshold_tokens/],
    ["[memory.consolidation]\ntemperature = 5", /\[memory.consolidation\] temperature/],
    ["[memory.short_term]\nmax_size_kb = 0", /\[memory.short_term\] max_size_kb/],
    ["[memory.dream]\nemergency_threshold_kb = -1", /\[memory.dream\] emergency_threshold_kb/],
    ["scheduler = 5", /\[scheduler\] must be a table/],
  ])("rejects %s", (toml, message) => {
    expect(() => parseTomlConfig(toml + "\n")).toThrow(message);
  });

  it("accepts the boundary values", () => {
    const parsed = parseTomlConfig(
      [
        "[scheduler]",
        "max_concurrent_runs = 1",
        "fallback_tick_seconds = 1",
        "shutdown_grace_seconds = 0",
        "trigger_retry_limit = 0",
        "[memory.consolidation]",
        "min_keep_turns = 0",
        "temperature = 0",
      ].join("\n") + "\n",
    );
    expect(parsed.scheduler.max_concurrent_runs).toBe(1);
    expect(parsed.scheduler.shutdown_grace_seconds).toBe(0);
  });
});
