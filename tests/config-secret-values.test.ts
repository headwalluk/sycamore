import { describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { findConfigSecrets } from "../src/config/secret-values.js";

describe("findConfigSecrets", () => {
  it("finds api keys, passwords and the passphrase wherever they sit", () => {
    const toml = parseToml(`
[providers.anthropic]
api_key = "sk-ant-fake"

[providers.ollama]
base_url = "http://localhost:11434"
api_key = "sk-local-fake"

[tools.web_search.brave]
api_key = "BSA-fake"

[activity.mqtt]
username = "sam"
password = "mqtt-fake"

[secrets]
passphrase = "passphrase-fake"

[hub]
token_secret = "socials_token"
`);

    expect(findConfigSecrets(toml)).toEqual([
      { label: "providers.anthropic.api_key", values: ["sk-ant-fake"] },
      { label: "providers.ollama.api_key", values: ["sk-local-fake"] },
      { label: "tools.web_search.brave.api_key", values: ["BSA-fake"] },
      { label: "activity.mqtt.password", values: ["mqtt-fake"] },
      { label: "secrets.passphrase", values: ["passphrase-fake"] },
    ]);
  });

  it("finds the password in a URL connection string, encoded and decoded", () => {
    const toml = { database: { connection: "postgres://sam:p%40ss-fake@localhost/sycamore" } };

    expect(findConfigSecrets(toml)).toEqual([
      { label: "database.connection password", values: ["p%40ss-fake", "p@ss-fake"] },
    ]);
  });

  it("finds the password in a key/value connection string", () => {
    const toml = { database: { connection: "host=db password=kv-fake dbname=sycamore" } };

    expect(findConfigSecrets(toml)).toEqual([
      { label: "database.connection password", values: ["kv-fake"] },
    ]);
  });

  it("finds nothing in a config without secrets, or a connection without a password", () => {
    const toml = {
      database: { connection: "postgres://localhost/sycamore" },
      log: { level: "info" },
    };

    expect(findConfigSecrets(toml)).toEqual([]);
  });

  it("finds values under token and secret keys too, but not a key that names a secret", () => {
    const toml = {
      mcp: { servers: [{ name: "crm", token: "mcp-token-fake", secret: "mcp-secret-fake" }] },
      hub: { token_secret: "socials_token" },
    };

    expect(findConfigSecrets(toml)).toEqual([
      { label: "mcp.servers.0.token", values: ["mcp-token-fake"] },
      { label: "mcp.servers.0.secret", values: ["mcp-secret-fake"] },
    ]);
  });

  it("skips an empty value", () => {
    expect(findConfigSecrets({ activity: { mqtt: { password: "" } } })).toEqual([]);
  });
});
