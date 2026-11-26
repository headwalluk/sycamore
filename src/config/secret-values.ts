/**
 * Finds the secret values in a parsed `sycamore.toml`, so the daemon can redact them from tool
 * results. A value counts as secret by its key name, wherever it sits, so a new `api_key` or
 * `password` setting is covered without a change here.
 */

/** Keys whose string values are secrets, in any table. */
const SECRET_KEY_NAMES: ReadonlySet<string> = new Set([
  "api_key",
  "password",
  "passphrase",
  "token",
  "secret",
]);

/** `[database] connection` holds a secret only in its password part. */
const DATABASE_SECTION = "database";
const CONNECTION_KEY = "connection";

/** A `password=…` pair in a key/value connection string (`host=db password=… dbname=…`). */
const CONNECTION_PASSWORD_PAIR = /(?:^|\s)password=(\S+)/;

export interface ConfigSecret {
  /** Where it sits, as a TOML path: `providers.anthropic.api_key`. */
  label: string;
  /** The value, and any other spelling of it (a URL-encoded password, decoded). */
  values: string[];
}

/** Every secret value in the parsed TOML, labelled by path. */
export function findConfigSecrets(toml: unknown): ConfigSecret[] {
  const found: ConfigSecret[] = [];
  collect(toml, [], found);
  return found;
}

/** Walk tables and arrays of tables, recording secret strings. */
function collect(node: unknown, path: string[], found: ConfigSecret[]): void {
  if (Array.isArray(node)) {
    for (const [index, item] of node.entries()) {
      collect(item, [...path, String(index)], found);
    }
  } else if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      const childPath = [...path, key];
      const label = childPath.join(".");
      const isSecretKey = SECRET_KEY_NAMES.has(key) && typeof value === "string";
      const isConnection =
        path.length === 1 && path[0] === DATABASE_SECTION && key === CONNECTION_KEY;
      const connectionValues = isConnection ? connectionPasswords(value) : [];
      if (isSecretKey && value.length > 0) {
        found.push({ label, values: [value] });
      } else if (connectionValues.length > 0) {
        found.push({ label: `${label} password`, values: connectionValues });
      } else {
        collect(value, childPath, found);
      }
    }
  }
}

/** The password in a connection string, in URL form or as a `password=` pair, in each spelling. */
function connectionPasswords(connection: unknown): string[] {
  const passwords = new Set<string>();
  if (typeof connection === "string") {
    const pair = CONNECTION_PASSWORD_PAIR.exec(connection);
    if (pair?.[1] !== undefined) {
      passwords.add(pair[1]);
    }
    const encoded = URL.canParse(connection) ? new URL(connection).password : "";
    if (encoded.length > 0) {
      passwords.add(encoded);
      passwords.add(decodedOrAsIs(encoded));
    }
  }
  return [...passwords];
}

/** A percent-encoded value decoded, or unchanged when it isn't valid encoding. */
function decodedOrAsIs(encoded: string): string {
  let decoded = encoded;
  try {
    decoded = decodeURIComponent(encoded);
  } catch (error) {
    if (!(error instanceof URIError)) {
      throw error;
    }
  }
  return decoded;
}
