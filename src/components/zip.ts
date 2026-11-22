/**
 * Zips a component for upload, and unpacks a downloaded one within bounds.
 *
 * Every entry sits under one top-level folder named after the slug, which is
 * the layout the hub requires and serves. Unpacking checks the bounds from the
 * zip's directory before decompressing anything, so a zip bomb is refused
 * without being expanded.
 */

import { unzipSync, zipSync, type Zippable } from "fflate";

import { COMPONENTS_DEFAULTS } from "../constants.js";
import type { ComponentFile } from "./content-hash.js";

/** Builds the zip the hub expects: `<slug>/<path>` for every file. */
export function buildComponentZip(slug: string, files: ComponentFile[]): Buffer {
  const entries: Zippable = {};
  for (const file of files) {
    entries[`${slug}/${file.path}`] = new Uint8Array(file.data);
  }
  return Buffer.from(zipSync(entries));
}

/**
 * Unpacks a component zip into its files, relative to the slug's folder.
 * Throws on anything an installed component mustn't contain.
 */
export function unpackComponentZip(zip: Buffer, slug: string): ComponentFile[] {
  const prefix = `${slug}/`;
  let entryCount = 0;
  let unpackedBytes = 0;

  const entries = unzipSync(new Uint8Array(zip), {
    filter: (entry) => {
      const isFolderEntry = entry.name.endsWith("/");
      if (isFolderEntry) return false;
      entryCount += 1;
      unpackedBytes += entry.originalSize;
      if (entryCount > COMPONENTS_DEFAULTS.MAX_FILES) {
        throw new Error(`The zip has more than ${COMPONENTS_DEFAULTS.MAX_FILES} files`);
      }
      if (unpackedBytes > COMPONENTS_DEFAULTS.MAX_UNPACKED_BYTES) {
        throw new Error(
          `The zip unpacks to more than ${COMPONENTS_DEFAULTS.MAX_UNPACKED_BYTES} bytes`,
        );
      }
      assertSafeEntryName(entry.name, prefix);
      return true;
    },
  });

  return Object.entries(entries).map(([name, data]) => ({
    path: name.slice(prefix.length),
    data: Buffer.from(data),
  }));
}

function assertSafeEntryName(name: string, prefix: string): void {
  if (!name.startsWith(prefix)) {
    throw new Error(`"${name}" is outside the component's folder "${prefix}"`);
  }
  const segments = name.slice(prefix.length).split("/");
  const isUnsafe = segments.some(
    (segment) => segment === "" || segment === "." || segment === "..",
  );
  if (isUnsafe || name.includes("\\")) {
    throw new Error(`"${name}" is not a safe path`);
  }
}
