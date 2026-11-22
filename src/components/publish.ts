/**
 * Publishing a component from its folder: register it if it's new, create or reuse the draft release, upload the
 * zip, and submit it if the hub's checks pass. Then mark the folder as
 * installed at that release, so the owner's own copy counts as running it.
 *
 * Sycamore doesn't repeat the hub's checks: a draft's report is advisory, so a
 * failed check stops here with the release still a draft. Fix the folder and
 * publish again, and the same draft takes the new upload.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { parseHelperMetadata } from "../helpers/parse.js";
import type { HelperMetadataFile } from "../helpers/types.js";
import { hashFiles, readComponentFolder } from "./content-hash.js";
import type { HubClient, HubRelease } from "./hub-client.js";
import { readManifest } from "./manifest.js";
import { writeMarker } from "./marker.js";
import { buildComponentZip } from "./zip.js";

const METADATA_FILES: HelperMetadataFile[] = ["README.md", "SKILL.md"];
const HUB_NAME_MAX_CHARS = 80;

export interface PublishOptions {
  /** Must match `component.json` when given. */
  version?: string;
  changelog?: string;
  /** Upload and report, but don't submit. */
  isDraftOnly: boolean;
}

export interface PublishResult {
  type: string;
  slug: string;
  version: string;
  isNewComponent: boolean;
  release: HubRelease;
  /** False when a check failed, or `isDraftOnly` was set. */
  isSubmitted: boolean;
  /** Editors' leftovers in the folder that weren't uploaded. */
  leftOut: string[];
}

export async function publishComponent(
  client: HubClient,
  hubUrl: string,
  dir: string,
  options: PublishOptions,
): Promise<PublishResult> {
  const manifest = await readManifest(dir);
  const { type, slug, version } = manifest;
  if (basename(dir) !== slug) {
    throw new Error(
      `The folder is named "${basename(dir)}" but component.json says "${slug}"; they must match`,
    );
  }
  if (options.version !== undefined && options.version !== version) {
    throw new Error(
      `--version ${options.version} doesn't match component.json's ${version}. Update component.json first.`,
    );
  }

  const leftOut: string[] = [];
  const files = await readComponentFolder(dir, leftOut);
  const { contentHash } = hashFiles(files, new Set(manifest.executables));
  const metadata = readHelperMetadata(dir, slug);

  // Register the component the first time.
  const existing = await client.getComponent(type, slug);
  const isNewComponent = existing === null;
  if (isNewComponent) {
    await client.registerComponent({
      type,
      slug,
      name: metadata.name.slice(0, HUB_NAME_MAX_CHARS),
      description: metadata.description,
    });
  }

  // Create the draft, or reuse it after a failed check.
  const current = isNewComponent ? null : await client.getRelease(type, slug, version);
  if (current === null) {
    await client.createRelease(type, slug, { version, changelog: options.changelog });
  } else if (current.status !== "draft") {
    throw new Error(
      `${slug} ${version} was already submitted (it's ${current.status}). Publish a higher version.`,
    );
  } else if (options.changelog !== undefined) {
    await client.updateChangelog(type, slug, version, options.changelog);
  }

  let release = await client.uploadAsset(type, slug, version, buildComponentZip(slug, files));
  const hasPassed = release.checks?.passed === true;
  if (!hasPassed || options.isDraftOnly) {
    return { type, slug, version, isNewComponent, release, isSubmitted: false, leftOut };
  }
  if (release.content_hash !== contentHash) {
    throw new Error(
      `The hub hashed ${slug} ${version} as ${release.content_hash}, but it's ${contentHash} here. Not submitted.`,
    );
  }

  release = await client.submitRelease(type, slug, version);
  writeMarker(dir, {
    hub: hubUrl,
    type,
    slug,
    version,
    content_hash: contentHash,
    pinned: false,
    installed_at: new Date().toISOString(),
  });
  return { type, slug, version, isNewComponent, release, isSubmitted: true, leftOut };
}

function readHelperMetadata(dir: string, slug: string): { name: string; description: string } {
  for (const file of METADATA_FILES) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    const result = parseHelperMetadata({
      slug,
      dirPath: dir,
      metadataFile: file,
      raw: readFileSync(path, "utf-8"),
    });
    if (result.kind === "failure") {
      throw new Error(`${path}: ${result.detail ?? result.reason}`);
    }
    return { name: result.helper.name, description: result.helper.description };
  }
  throw new Error(`${dir} has no README.md or SKILL.md with a description`);
}
