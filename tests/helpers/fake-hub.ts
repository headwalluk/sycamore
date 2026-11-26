/**
 * An in-memory stand-in for sycamore-hub's component routes, enough to drive
 * Sycamore's client end to end in tests. `installFakeHubFetch` routes the
 * global `fetch` to it through Fastify's `inject`, so no port is bound.
 *
 * It stores the uploaded zip as the asset (the real hub rebuilds a canonical
 * one, which only changes `asset.sha256`). A file named `FAIL_CHECK` in a
 * component fails the checks, so tests can exercise a failed upload.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { vi } from "vitest";

import { hashFiles, HASH_PREFIX, sha256Hex } from "../../src/components/content-hash.js";
import { parseManifest } from "../../src/components/manifest.js";
import { unpackComponentZip } from "../../src/components/zip.js";

export const FAKE_HUB_URL = "http://hub.test";
export const FAIL_CHECK_FILE = "FAIL_CHECK";

interface FakeRelease {
  version: string;
  status: string;
  changelog: string | null;
  zip: Buffer | null;
  content_hash: string | null;
  executables: string[] | null;
  requires: Record<string, string[]> | null;
  checksPassed: boolean;
}

interface FakeComponent {
  type: string;
  slug: string;
  name: string;
  description: string | null;
  releases: FakeRelease[];
}

export interface FakeHub {
  app: FastifyInstance;
  components: Map<string, FakeComponent>;
  /** Approve a release, as `sychub components approve` would. */
  approve(slug: string, version: string): void;
  /** Make the next download of this release return different bytes. */
  corruptDownload(slug: string, version: string): void;
}

function releaseJson(release: FakeRelease): Record<string, unknown> {
  return {
    version: release.version,
    status: release.status,
    changelog: release.changelog,
    asset: release.zip
      ? { sha256: HASH_PREFIX + sha256Hex(release.zip), size: release.zip.length, uploaded_at: "" }
      : null,
    content_hash: release.content_hash,
    executables: release.executables,
    requires: release.requires,
    checks: release.zip
      ? {
          passed: release.checksPassed,
          results: [
            {
              name: "state_files",
              result: release.checksPassed ? "passed" : "failed",
              detail: release.checksPassed ? null : `${FAIL_CHECK_FILE} looks like state`,
            },
          ],
        }
      : null,
    flags: [],
  };
}

function hubError(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

export function createFakeHub(): FakeHub {
  const components = new Map<string, FakeComponent>();
  const corrupted = new Set<string>();
  const app = Fastify({ logger: false });
  app.addContentTypeParser("application/zip", { parseAs: "buffer" }, (unusedRequest, body, done) =>
    done(null, body),
  );

  const find = (type: string, slug: string): FakeComponent | undefined =>
    components.get(`${type}/${slug}`);
  const latestPublished = (component: FakeComponent): FakeRelease | undefined =>
    component.releases.find((release) => release.status === "published");

  app.get<{ Params: { type: string; slug: string } }>(
    "/v1/components/:type/:slug",
    async (request, reply) => {
      const component = find(request.params.type, request.params.slug);
      if (!component) return reply.code(404).send(hubError("not_found", "No such component"));
      return {
        component: {
          type: component.type,
          slug: component.slug,
          name: component.name,
          description: component.description,
          owner: { handle: "coop" },
          latest_version: latestPublished(component)?.version ?? null,
        },
        releases: component.releases.map((release) => ({
          version: release.version,
          status: release.status,
          created_at: "",
          submitted_at: null,
          decided_at: null,
        })),
      };
    },
  );

  app.post<{ Body: { type: string; slug: string; name: string; description?: string } }>(
    "/v1/components",
    async (request, reply) => {
      const { type, slug, name, description } = request.body;
      if (find(type, slug)) return reply.code(409).send(hubError("component_exists", "Taken"));
      components.set(`${type}/${slug}`, {
        type,
        slug,
        name,
        description: description ?? null,
        releases: [],
      });
      return reply.code(201).send({ component: { type, slug, name } });
    },
  );

  app.post<{
    Params: { type: string; slug: string };
    Body: { version: string; changelog?: string };
  }>("/v1/components/:type/:slug/releases", async (request, reply) => {
    const component = find(request.params.type, request.params.slug);
    if (!component) return reply.code(404).send(hubError("not_found", "No such component"));
    const release: FakeRelease = {
      version: request.body.version,
      status: "draft",
      changelog: request.body.changelog ?? null,
      zip: null,
      content_hash: null,
      executables: null,
      requires: null,
      checksPassed: false,
    };
    component.releases.unshift(release);
    return reply.code(201).send({ release: releaseJson(release) });
  });

  const findRelease = (params: { type: string; slug: string; version: string }) =>
    find(params.type, params.slug)?.releases.find((release) => release.version === params.version);

  app.get<{ Params: { type: string; slug: string; version: string } }>(
    "/v1/components/:type/:slug/releases/:version",
    async (request, reply) => {
      const release = findRelease(request.params);
      if (!release) return reply.code(404).send(hubError("not_found", "No such release"));
      return { release: releaseJson(release) };
    },
  );

  app.patch<{
    Params: { type: string; slug: string; version: string };
    Body: { changelog: string };
  }>("/v1/components/:type/:slug/releases/:version", async (request, reply) => {
    const release = findRelease(request.params);
    if (!release) return reply.code(404).send(hubError("not_found", "No such release"));
    release.changelog = request.body.changelog;
    return { release: releaseJson(release) };
  });

  app.put<{ Params: { type: string; slug: string; version: string }; Body: Buffer }>(
    "/v1/components/:type/:slug/releases/:version/asset",
    async (request, reply) => {
      const release = findRelease(request.params);
      if (!release) return reply.code(404).send(hubError("not_found", "No such release"));
      const files = unpackComponentZip(request.body, request.params.slug);
      const manifestFile = files.find((file) => file.path === "component.json");
      const manifest = parseManifest(manifestFile?.data.toString("utf-8") ?? "");
      release.zip = request.body;
      release.executables = manifest.executables;
      release.requires = manifest.requires;
      release.content_hash = hashFiles(files, new Set(manifest.executables)).contentHash;
      release.checksPassed = !files.some((file) => file.path === FAIL_CHECK_FILE);
      return { release: releaseJson(release) };
    },
  );

  app.post<{ Params: { type: string; slug: string; version: string } }>(
    "/v1/components/:type/:slug/releases/:version/submit",
    async (request, reply) => {
      const release = findRelease(request.params);
      if (!release) return reply.code(404).send(hubError("not_found", "No such release"));
      release.status = release.checksPassed ? "in_review" : "quarantined";
      return { release: releaseJson(release) };
    },
  );

  app.get<{ Params: { type: string; slug: string; version: string } }>(
    "/v1/components/:type/:slug/releases/:version/asset",
    async (request, reply) => {
      const release = findRelease(request.params);
      if (!release || release.status !== "published" || !release.zip) {
        return reply.code(404).send(hubError("not_found", "Not downloadable"));
      }
      const key = `${request.params.slug}@${request.params.version}`;
      const body = corrupted.has(key)
        ? Buffer.concat([release.zip, Buffer.from("x")])
        : release.zip;
      return reply.header("content-type", "application/zip").send(body);
    },
  );

  app.post<{
    Body: { installed: { type: string; slug: string; version: string; hash: string }[] };
  }>("/v1/components/updates", async (request) => {
    const results = request.body.installed.map((item) => {
      const component = find(item.type, item.slug);
      if (!component) {
        return { ...item, result: "unknown", message: "Unknown", latest: null };
      }
      const latest = latestPublished(component);
      const latestJson =
        latest && latest.zip && latest.content_hash
          ? {
              version: latest.version,
              content_hash: latest.content_hash,
              asset_sha256: HASH_PREFIX + sha256Hex(latest.zip),
              asset_size: latest.zip.length,
              asset_url: `/v1/components/${item.type}/${item.slug}/releases/${latest.version}/asset`,
              requires: latest.requires ?? {},
              flags: [],
            }
          : null;
      const matched = component.releases.find(
        (release) =>
          release.version === item.version &&
          release.content_hash === item.hash &&
          (release.status === "published" || release.status === "withdrawn"),
      );
      if (!matched) {
        return { ...item, result: "hash_mismatch", message: "Never published", latest: latestJson };
      }
      if (matched.status === "withdrawn") {
        return { ...item, result: "withdrawn", message: "Withdrawn", latest: latestJson };
      }
      if (latest && latest.version !== matched.version) {
        return { ...item, result: "update_available", message: "Update", latest: latestJson };
      }
      return { ...item, result: "up_to_date", message: "Up to date", latest: null };
    });
    return { results };
  });

  return {
    app,
    components,
    approve(slug, version) {
      for (const component of components.values()) {
        if (component.slug !== slug) continue;
        const release = component.releases.find((candidate) => candidate.version === version);
        if (release) release.status = "published";
        // Newest published first, like the hub's ordering.
        component.releases.sort((a, b) =>
          b.version.localeCompare(a.version, undefined, { numeric: true }),
        );
      }
    },
    corruptDownload(slug, version) {
      corrupted.add(`${slug}@${version}`);
    },
  };
}

/** Routes global `fetch` calls for FAKE_HUB_URL to the fake hub. */
export function installFakeHubFetch(hub: FakeHub): void {
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const body = init.body === undefined ? undefined : Buffer.from(init.body as Uint8Array);
    const response = await hub.app.inject({
      method: (init.method ?? "GET") as "GET",
      url: url.pathname + url.search,
      headers: init.headers as Record<string, string>,
      payload: body,
    });
    return new Response(response.rawPayload, {
      status: response.statusCode,
      headers: response.headers as Record<string, string>,
    });
  });
}
