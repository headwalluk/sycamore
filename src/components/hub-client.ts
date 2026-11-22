/**
 * A small client for sycamore-hub's component routes (`/v1/components…`).
 *
 * Errors from the hub arrive as `{ error: { code, message, details } }` and
 * are thrown as `HubError`, so callers can act on the stable `code` and show
 * the `message`. The token is only ever put in the Authorization header,
 * never in a message or log line.
 */

import { COMPONENTS_DEFAULTS } from "../constants.js";
import { config } from "../config/index.js";
import { resolveDirectories } from "../directories.js";
import { loadTomlConfig } from "../config/toml.js";
import { log } from "../lib/log.js";
import { initSecretsBackend } from "../secrets/init.js";

const MILLIS_PER_SECOND = 1000;

export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> | undefined,
  ) {
    super(message);
    this.name = "HubError";
  }
}

export interface HubComponent {
  type: string;
  slug: string;
  name: string;
  description: string | null;
  owner: { handle: string } | null;
  latest_version: string | null;
}

export interface HubReleaseSummary {
  version: string;
  status: string;
  created_at: string;
  submitted_at: string | null;
  decided_at: string | null;
}

export interface HubCheckResult {
  name: string;
  result: "passed" | "failed" | "not_run";
  detail: string | null;
}

export interface HubFlag {
  code: string;
  detail: string | null;
}

export interface HubRelease {
  version: string;
  status: string;
  changelog: string | null;
  asset: { sha256: string; size: number; uploaded_at: string } | null;
  content_hash: string | null;
  executables: string[] | null;
  requires: Record<string, string[]> | null;
  checks: { passed: boolean; results: HubCheckResult[] } | null;
  flags: HubFlag[] | null;
}

export interface InstalledReport {
  type: string;
  slug: string;
  version: string;
  hash: string;
}

export type UpdateResult =
  "up_to_date" | "update_available" | "withdrawn" | "hash_mismatch" | "unknown";

export interface UpdateAnswer {
  type: string;
  slug: string;
  version: string;
  result: UpdateResult;
  message: string;
  latest: {
    version: string;
    content_hash: string;
    asset_sha256: string;
    asset_size: number;
    asset_url: string;
    requires: Record<string, string[]>;
    flags: HubFlag[];
  } | null;
}

export interface DownloadedAsset {
  data: Buffer;
  assetSha256: string | null;
  contentHash: string | null;
}

export class HubClient {
  constructor(
    readonly url: string,
    private readonly token: string,
  ) {}

  listComponents(query: { q?: string; type?: string } = {}): Promise<HubComponent[]> {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.type) params.set("type", query.type);
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    return this.json<{ components: HubComponent[] }>("GET", `/components${suffix}`).then(
      (body) => body.components,
    );
  }

  /** The component and the releases this caller may see, or null if it isn't registered. */
  async getComponent(
    type: string,
    slug: string,
  ): Promise<{ component: HubComponent; releases: HubReleaseSummary[] } | null> {
    try {
      return await this.json("GET", `/components/${type}/${slug}`);
    } catch (err) {
      if (err instanceof HubError && err.status === 404) return null;
      throw err;
    }
  }

  async registerComponent(fields: {
    type: string;
    slug: string;
    name: string;
    description?: string;
  }): Promise<HubComponent> {
    const body = await this.json<{ component: HubComponent }>("POST", "/components", fields);
    return body.component;
  }

  async getRelease(type: string, slug: string, version: string): Promise<HubRelease | null> {
    try {
      const body = await this.json<{ release: HubRelease }>(
        "GET",
        `/components/${type}/${slug}/releases/${version}`,
      );
      return body.release;
    } catch (err) {
      if (err instanceof HubError && err.status === 404) return null;
      throw err;
    }
  }

  async createRelease(
    type: string,
    slug: string,
    fields: { version: string; changelog?: string },
  ): Promise<HubRelease> {
    const body = await this.json<{ release: HubRelease }>(
      "POST",
      `/components/${type}/${slug}/releases`,
      fields,
    );
    return body.release;
  }

  async updateChangelog(
    type: string,
    slug: string,
    version: string,
    changelog: string,
  ): Promise<HubRelease> {
    const body = await this.json<{ release: HubRelease }>(
      "PATCH",
      `/components/${type}/${slug}/releases/${version}`,
      { changelog },
    );
    return body.release;
  }

  async uploadAsset(type: string, slug: string, version: string, zip: Buffer): Promise<HubRelease> {
    const response = await this.request(
      "PUT",
      `/components/${type}/${slug}/releases/${version}/asset`,
      {
        body: zip,
        contentType: "application/zip",
      },
    );
    const body = (await response.json()) as { release: HubRelease };
    return body.release;
  }

  async submitRelease(type: string, slug: string, version: string): Promise<HubRelease> {
    const body = await this.json<{ release: HubRelease }>(
      "POST",
      `/components/${type}/${slug}/releases/${version}/submit`,
    );
    return body.release;
  }

  async checkUpdates(installed: InstalledReport[]): Promise<UpdateAnswer[]> {
    const body = await this.json<{ results: UpdateAnswer[] }>("POST", "/components/updates", {
      installed,
    });
    return body.results;
  }

  /** Downloads a published release's zip. `assetPath` is the API path, from `/v1`. */
  async downloadAsset(assetPath: string): Promise<DownloadedAsset> {
    const pathFromV1 = assetPath.startsWith(COMPONENTS_DEFAULTS.API_PREFIX)
      ? assetPath.slice(COMPONENTS_DEFAULTS.API_PREFIX.length)
      : assetPath;
    const response = await this.request("GET", pathFromV1);
    return {
      data: Buffer.from(await response.arrayBuffer()),
      assetSha256: response.headers.get("x-asset-sha256"),
      contentHash: response.headers.get("x-content-hash"),
    };
  }

  private async json<T>(method: string, path: string, payload?: unknown): Promise<T> {
    const response = await this.request(method, path, {
      body: payload === undefined ? undefined : JSON.stringify(payload),
      contentType: payload === undefined ? undefined : "application/json",
    });
    return (await response.json()) as T;
  }

  private async request(
    method: string,
    path: string,
    options: { body?: string | Buffer; contentType?: string } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (options.contentType) headers["content-type"] = options.contentType;

    const address = `${this.url}${COMPONENTS_DEFAULTS.API_PREFIX}${path}`;
    let response: Response;
    try {
      response = await fetch(address, {
        method,
        headers,
        body: options.body === undefined ? undefined : new Uint8Array(Buffer.from(options.body)),
        signal: AbortSignal.timeout(
          COMPONENTS_DEFAULTS.REQUEST_TIMEOUT_SECONDS * MILLIS_PER_SECOND,
        ),
      });
    } catch (err) {
      throw new Error(
        `Couldn't reach the hub at ${this.url}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    if (!response.ok) {
      throw await hubErrorFrom(response, method, path);
    }
    return response;
  }
}

async function hubErrorFrom(response: Response, method: string, path: string): Promise<HubError> {
  const text = await response.text();
  try {
    const body = JSON.parse(text) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    if (body.error?.code) {
      return new HubError(
        response.status,
        body.error.code,
        body.error.message ?? body.error.code,
        body.error.details,
      );
    }
  } catch (err) {
    log.debug("hub error response is not JSON", {
      method,
      path,
      status: response.status,
      error: err,
    });
  }
  return new HubError(
    response.status,
    "http_error",
    `${method} ${path} failed with HTTP ${response.status}`,
    undefined,
  );
}

/**
 * A client for the configured hub, with this agent's token from its secrets.
 * Refuses when `[hub] url` is unset or the token secret is missing.
 */
export async function createHubClient(): Promise<HubClient> {
  if (config.hub === undefined) {
    throw new Error(
      'Components are off: [hub] url is not set in sycamore.toml. Set it (e.g. url = "http://sycamorehub.local:4020") to turn them on.',
    );
  }
  const directories = resolveDirectories();
  const toml = loadTomlConfig(`${directories.sycamore}/sycamore.toml`);
  const { backend } = await initSecretsBackend({
    tomlSecrets: toml.secrets,
    passphrase: config.secrets.passphrase,
    dataDir: directories.data,
  });
  if (!backend) {
    throw new Error("Secrets are not configured, so the hub token can't be read.");
  }
  const entry = await backend.get(config.hub.tokenSecret);
  if (!entry) {
    throw new Error(
      `No secret named "${config.hub.tokenSecret}" holds the hub token. Set it with \`sycamore secret set ${config.hub.tokenSecret}\`, or point [hub] token_secret at the right one.`,
    );
  }
  return new HubClient(config.hub.url, entry.value);
}
