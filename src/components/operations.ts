/**
 * The operations behind `sycamore components …` and the `components`
 * housekeeping target. Each takes its collaborators as arguments, so tests can
 * run them against a temporary helpers directory and a stub hub.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { COMPONENTS_DEFAULTS } from "../constants.js";
import { log } from "../lib/log.js";
import type { HubClient, UpdateAnswer } from "./hub-client.js";
import {
  cachedReleases,
  installRelease,
  moveAside,
  readCachedHashes,
  type ExistingCopyPolicy,
  type InstallOutcome,
} from "./install.js";
import { currentContentHash, inspectFolder, managedOnly, scanInstalled } from "./installed.js";
import { readMarker, writeMarker } from "./marker.js";
import type { ComponentPaths } from "./paths.js";
import { compareVersions } from "./version.js";

export interface ComponentRef {
  type: string;
  slug: string;
  version?: string;
}

/** Parses `helper/email-maildir`, `email-maildir` or `helper/email-maildir@1.0.2`. */
export function parseComponentRef(ref: string): ComponentRef {
  const [name, version] = ref.split("@", 2);
  const parts = name.split("/");
  const isTyped = parts.length === 2;
  if (parts.length > 2 || name === "") {
    throw new Error(`"${ref}" isn't a component: use helper/<slug>, optionally with @<version>`);
  }
  return {
    type: isTyped ? parts[0] : COMPONENTS_DEFAULTS.HELPER_TYPE,
    slug: isTyped ? parts[1] : parts[0],
    version: version === undefined || version === "" ? undefined : version,
  };
}

export interface OperationContext {
  client: HubClient;
  paths: ComponentPaths;
  hubUrl: string;
  cacheKeep: number;
}

/** Installs a published release: the highest, or the one named. */
export async function installComponent(
  context: OperationContext,
  ref: ComponentRef,
  policy: ExistingCopyPolicy,
): Promise<InstallOutcome> {
  const found = await context.client.getComponent(ref.type, ref.slug);
  if (found === null) {
    throw new Error(`No ${ref.type} "${ref.slug}" is registered on the hub`);
  }
  const version = ref.version ?? found.component.latest_version;
  if (version === null || version === undefined) {
    throw new Error(`${ref.type}/${ref.slug} has no published release yet`);
  }
  const release = await context.client.getRelease(ref.type, ref.slug, version);
  const isDownloadable = release !== null && release.status === "published";
  if (!isDownloadable || release.content_hash === null || release.asset === null) {
    throw new Error(`${ref.type}/${ref.slug} ${version} isn't a published release`);
  }
  return installRelease(
    context.client,
    context.paths,
    {
      type: ref.type,
      slug: ref.slug,
      version,
      contentHash: release.content_hash,
      assetSha256: release.asset.sha256,
      assetPath: `/components/${ref.type}/${ref.slug}/releases/${version}/asset`,
    },
    { policy, hubUrl: context.hubUrl, cacheKeep: context.cacheKeep },
  );
}

/**
 * Marks a hand-made copy as installed, when its files exactly match a
 * published release. Changes no files.
 */
export async function adoptComponent(
  context: OperationContext,
  ref: ComponentRef,
): Promise<{ version: string }> {
  const dir = join(context.paths.helpersRoot, ref.slug);
  if (!existsSync(dir)) {
    throw new Error(`${dir} doesn't exist; there's nothing to adopt`);
  }
  if (readMarker(dir) !== null) {
    throw new Error(`${dir} is already installed from the hub`);
  }
  const found = await context.client.getComponent(ref.type, ref.slug);
  if (found === null) {
    throw new Error(`No ${ref.type} "${ref.slug}" is registered on the hub`);
  }

  const hash = await currentContentHash(dir);
  const published = found.releases.filter((release) => release.status === "published");
  for (const summary of published) {
    const release = await context.client.getRelease(ref.type, ref.slug, summary.version);
    if (release?.content_hash === hash) {
      writeMarker(dir, {
        hub: context.hubUrl,
        type: ref.type,
        slug: ref.slug,
        version: summary.version,
        content_hash: hash,
        pinned: false,
        installed_at: new Date().toISOString(),
      });
      return { version: summary.version };
    }
  }
  throw new Error(
    `${dir} matches no published release of ${ref.type}/${ref.slug} (its hash is ${hash}). Use --replace to move it aside and install.`,
  );
}

/** Asks the hub about every managed component. */
export async function checkInstalled(
  context: OperationContext,
): Promise<{ slug: string; pinned: boolean; isModified: boolean; answer: UpdateAnswer }[]> {
  const managed = managedOnly(await scanInstalled(context.paths.helpersRoot));
  if (managed.length === 0) return [];
  const answers = await context.client.checkUpdates(
    managed.map((entry) => ({
      type: entry.marker.type,
      slug: entry.marker.slug,
      version: entry.marker.version,
      // Report what is really on disk: the hub records it as what this instance runs.
      hash: entry.currentHash,
    })),
  );
  return managed.map((entry, index) => ({
    slug: entry.marker.slug,
    pinned: entry.marker.pinned,
    isModified: entry.isModified,
    answer: answers[index],
  }));
}

export interface UpdateSummary {
  updated: InstallOutcome[];
  skipped: { slug: string; reason: string }[];
  failed: { slug: string; error: string }[];
  current: string[];
}

/**
 * Installs every available update that isn't pinned or modified, or just the
 * one named. The overnight housekeeping target calls this with no name.
 */
export async function updateComponents(
  context: OperationContext,
  only?: ComponentRef,
): Promise<UpdateSummary> {
  const summary: UpdateSummary = { updated: [], skipped: [], failed: [], current: [] };
  const checked = await checkInstalled(context);
  const selected = only ? checked.filter((item) => item.slug === only.slug) : checked;
  if (only && selected.length === 0) {
    throw new Error(`${only.type}/${only.slug} isn't installed from the hub`);
  }

  for (const item of selected) {
    const { answer } = item;
    if (item.isModified) {
      summary.skipped.push({ slug: item.slug, reason: "changed locally" });
      continue;
    }
    if (answer.result === "up_to_date") {
      summary.current.push(item.slug);
      continue;
    }
    if (answer.result !== "update_available" || answer.latest === null) {
      summary.skipped.push({ slug: item.slug, reason: `${answer.result}: ${answer.message}` });
      continue;
    }
    if (item.pinned) {
      summary.skipped.push({
        slug: item.slug,
        reason: `pinned (${answer.latest.version} available)`,
      });
      continue;
    }
    try {
      summary.updated.push(
        await installRelease(
          context.client,
          context.paths,
          {
            type: answer.type,
            slug: answer.slug,
            version: answer.latest.version,
            contentHash: answer.latest.content_hash,
            assetSha256: answer.latest.asset_sha256,
            assetPath: answer.latest.asset_url,
          },
          { policy: "keep", hubUrl: context.hubUrl, cacheKeep: context.cacheKeep },
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error("component update failed", { slug: item.slug, error: message });
      summary.failed.push({ slug: item.slug, error: message });
    }
  }
  return summary;
}

/** Reinstalls an earlier release from the local cache: the one named, or the next lower. */
export async function rollbackComponent(
  paths: ComponentPaths,
  ref: ComponentRef,
  options: { hubUrl: string; cacheKeep: number },
): Promise<InstallOutcome> {
  const dir = join(paths.helpersRoot, ref.slug);
  const marker = readMarker(dir);
  if (marker === null) {
    throw new Error(`${ref.type}/${ref.slug} isn't installed from the hub`);
  }
  const cached = cachedReleases(paths, ref.type, ref.slug);
  const target = ref.version
    ? cached.find((release) => release.version === ref.version)
    : cached.find((release) => compareVersions(release.version, marker.version) < 0);
  if (target === undefined) {
    const available = cached.map((release) => release.version).join(", ") || "none";
    throw new Error(
      `No earlier release of ${ref.slug} is in the cache to roll back to (cached: ${available})`,
    );
  }
  const hashes = await readCachedHashes(target.zipPath);
  return installRelease(
    null,
    paths,
    {
      type: ref.type,
      slug: ref.slug,
      version: target.version,
      contentHash: hashes.content_hash,
      assetSha256: hashes.asset_sha256,
      assetPath: "",
    },
    { policy: "keep", ...options },
  );
}

export function setPinned(paths: ComponentPaths, ref: ComponentRef, pinned: boolean): string {
  const dir = join(paths.helpersRoot, ref.slug);
  const marker = readMarker(dir);
  if (marker === null) {
    throw new Error(`${ref.type}/${ref.slug} isn't installed from the hub`);
  }
  writeMarker(dir, { ...marker, pinned });
  return marker.version;
}

/** Moves an installed component out of the helpers directory. Nothing is deleted. */
export async function removeComponent(paths: ComponentPaths, ref: ComponentRef): Promise<string> {
  const dir = join(paths.helpersRoot, ref.slug);
  const entry = existsSync(dir) ? await inspectFolder(dir, ref.slug) : null;
  if (entry === null || entry.kind !== "managed") {
    throw new Error(`${ref.type}/${ref.slug} isn't installed from the hub`);
  }
  return moveAside(paths, dir, ref.slug);
}
