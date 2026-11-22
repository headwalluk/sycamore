/**
 * Installing a release: the same steps for `install`, `update` and
 * `rollback`. See docs/components.md.
 *
 *   1. check the destination: never overwrite a local change, or a hand-made
 *      copy, unless told to move it aside;
 *   2. take the zip from the cache, or download it, and check its SHA-256;
 *   3. unpack it within bounds into a staging folder next to the destination,
 *      with modes from the manifest's `executables`;
 *   4. check the unpacked files' content hash against the hub's;
 *   5. write the install marker, then swap the staging folder into place.
 *
 * Folders moved aside go to `<data>/components/replaced/`, never deleted.
 */

import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { COMPONENTS_DEFAULTS } from "../constants.js";
import { acquireProcessLock, type LockRelease } from "../lib/process-lock.js";
import { log } from "../lib/log.js";
import { HASH_PREFIX, hashFiles, sha256Hex, type ComponentFile } from "./content-hash.js";
import type { HubClient } from "./hub-client.js";
import { inspectFolder } from "./installed.js";
import { parseManifest } from "./manifest.js";
import { writeMarker } from "./marker.js";
import { cachedAssetPath, type ComponentPaths } from "./paths.js";
import { compareVersions } from "./version.js";
import { unpackComponentZip } from "./zip.js";

const EXECUTABLE_MODE = 0o755;
const PLAIN_MODE = 0o644;
const CACHE_META_SUFFIX = ".json";

/** A release to install, as the hub described it. */
export interface ReleaseSource {
  type: string;
  slug: string;
  version: string;
  contentHash: string;
  assetSha256: string;
  /** The download path, from `/v1`. Not needed when the zip is cached. */
  assetPath: string;
}

/** What to do with whatever is already at the destination. */
export type ExistingCopyPolicy =
  /** Refuse a hand-made copy or a modified managed one. */
  | "keep"
  /** Move any existing copy aside, modified or hand-made. */
  | "move_aside";

export interface InstallOutcome {
  slug: string;
  version: string;
  previousVersion: string | null;
  movedAsideTo: string | null;
}

export async function withComponentsLock<T>(
  paths: ComponentPaths,
  holder: string,
  body: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(paths.lockPath), { recursive: true });
  const release: LockRelease | null = await acquireProcessLock(paths.lockPath, { holder });
  if (release === null) {
    throw new Error(
      `Another components run holds ${paths.lockPath}. Wait for it to finish, or delete the file if nothing is running.`,
    );
  }
  try {
    return await body();
  } finally {
    release();
  }
}

export async function installRelease(
  client: HubClient | null,
  paths: ComponentPaths,
  source: ReleaseSource,
  options: { policy: ExistingCopyPolicy; hubUrl: string; cacheKeep: number },
): Promise<InstallOutcome> {
  if (source.type !== COMPONENTS_DEFAULTS.HELPER_TYPE) {
    throw new Error(`Sycamore can't install components of type "${source.type}" yet`);
  }
  const destination = join(paths.helpersRoot, source.slug);

  // 1. The destination.
  let previousVersion: string | null = null;
  let mustMoveAside = false;
  if (existsSync(destination)) {
    const existing = await inspectFolder(destination, source.slug);
    if (existing.kind === "local") {
      if (options.policy !== "move_aside") {
        throw new Error(
          `${destination} is a hand-made copy, not installed from the hub. Use --adopt to keep it (if it matches a published release) or --replace to move it aside.`,
        );
      }
      mustMoveAside = true;
    } else {
      previousVersion = existing.marker.version;
      if (existing.isModified) {
        if (options.policy !== "move_aside") {
          throw new Error(
            `${destination} has been changed since ${existing.marker.version} was installed. Local changes are never overwritten; use install --replace to move it aside and install anyway.`,
          );
        }
        mustMoveAside = true;
      }
    }
  }

  // 2. The zip, from the cache or the hub.
  const zip = await obtainZip(client, paths, source);

  // 3. Unpack, and 4. check the content hash.
  const files = unpackComponentZip(zip, source.slug);
  const manifest = manifestOf(files);
  if (manifest.slug !== source.slug || manifest.version !== source.version) {
    throw new Error(
      `The zip's component.json says ${manifest.slug} ${manifest.version}, not ${source.slug} ${source.version}`,
    );
  }
  const executables = new Set(manifest.executables);
  const { contentHash } = hashFiles(files, executables);
  if (contentHash !== source.contentHash) {
    throw new Error(
      `${source.slug} ${source.version} unpacked to ${contentHash}, not the hub's ${source.contentHash}. Nothing was installed.`,
    );
  }

  const staging = join(paths.helpersRoot, `.${source.slug}.staging`);
  await rm(staging, { recursive: true, force: true });
  for (const file of files) {
    const target = join(staging, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.data, {
      mode: executables.has(file.path) ? EXECUTABLE_MODE : PLAIN_MODE,
    });
  }

  // 5. The marker, then the swap.
  writeMarker(staging, {
    hub: options.hubUrl,
    type: source.type,
    slug: source.slug,
    version: source.version,
    content_hash: source.contentHash,
    pinned: false,
    installed_at: new Date().toISOString(),
  });

  let movedAsideTo: string | null = null;
  if (existsSync(destination)) {
    if (mustMoveAside) {
      movedAsideTo = await moveAside(paths, destination, source.slug);
    } else {
      const old = join(paths.helpersRoot, `.${source.slug}.old`);
      await rm(old, { recursive: true, force: true });
      await rename(destination, old);
      await rename(staging, destination);
      await rm(old, { recursive: true, force: true });
    }
  }
  if (!existsSync(destination)) {
    await rename(staging, destination);
  }

  await pruneCache(paths, source.type, source.slug, options.cacheKeep);
  log.info("component installed", {
    slug: source.slug,
    version: source.version,
    previousVersion,
    movedAsideTo,
  });
  return { slug: source.slug, version: source.version, previousVersion, movedAsideTo };
}

function manifestOf(files: ComponentFile[]): ReturnType<typeof parseManifest> {
  const manifestFile = files.find((file) => file.path === COMPONENTS_DEFAULTS.MANIFEST_FILENAME);
  if (!manifestFile) {
    throw new Error(`The zip has no ${COMPONENTS_DEFAULTS.MANIFEST_FILENAME}`);
  }
  return parseManifest(manifestFile.data.toString("utf-8"));
}

async function obtainZip(
  client: HubClient | null,
  paths: ComponentPaths,
  source: ReleaseSource,
): Promise<Buffer> {
  const cached = cachedAssetPath(paths, source.type, source.slug, source.version);
  if (existsSync(cached)) {
    const data = await readFile(cached);
    if (HASH_PREFIX + sha256Hex(data) === source.assetSha256) return data;
    log.warn("cached component zip doesn't match its hash; downloading again", { path: cached });
  }
  if (client === null) {
    throw new Error(
      `${source.slug} ${source.version} isn't in the cache, and the hub isn't available`,
    );
  }

  const downloaded = await client.downloadAsset(source.assetPath);
  const actual = HASH_PREFIX + sha256Hex(downloaded.data);
  if (actual !== source.assetSha256) {
    throw new Error(
      `The download of ${source.slug} ${source.version} has SHA-256 ${actual}, not the hub's ${source.assetSha256}. Nothing was installed.`,
    );
  }
  await mkdir(dirname(cached), { recursive: true });
  await writeFile(cached, downloaded.data);
  await writeFile(
    cached + CACHE_META_SUFFIX,
    `${JSON.stringify({ content_hash: source.contentHash, asset_sha256: source.assetSha256 }, null, 2)}\n`,
  );
  return downloaded.data;
}

/** Moves a folder into `replaced/<slug>-<timestamp>`, and returns where it went. */
export async function moveAside(
  paths: ComponentPaths,
  folder: string,
  slug: string,
): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = join(paths.replacedRoot, `${slug}-${stamp}`);
  await mkdir(paths.replacedRoot, { recursive: true });
  try {
    await rename(folder, target);
  } catch (err) {
    const isCrossDevice = (err as NodeJS.ErrnoException).code === "EXDEV";
    if (!isCrossDevice) throw err;
    log.info("helpers and data are on different filesystems; copying the folder aside", {
      folder,
      target,
    });
    await cp(folder, target, { recursive: true });
    await rm(folder, { recursive: true, force: true });
  }
  return target;
}

/** The cached releases of a component, newest first, with their recorded hashes. */
export function cachedReleases(
  paths: ComponentPaths,
  type: string,
  slug: string,
): { version: string; zipPath: string }[] {
  const dir = join(paths.cacheRoot, type, slug);
  if (!existsSync(dir)) return [];
  const prefix = `${slug}-`;
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".zip"))
    .map((name) => ({
      version: name.slice(prefix.length, -".zip".length),
      zipPath: join(dir, name),
    }))
    .sort((a, b) => compareVersions(b.version, a.version));
}

export async function readCachedHashes(
  zipPath: string,
): Promise<{ content_hash: string; asset_sha256: string }> {
  const raw = await readFile(zipPath + CACHE_META_SUFFIX, "utf-8");
  return JSON.parse(raw) as { content_hash: string; asset_sha256: string };
}

async function pruneCache(
  paths: ComponentPaths,
  type: string,
  slug: string,
  keep: number,
): Promise<void> {
  const stale = cachedReleases(paths, type, slug).slice(keep);
  for (const release of stale) {
    await rm(release.zipPath, { force: true });
    await rm(release.zipPath + CACHE_META_SUFFIX, { force: true });
  }
}
