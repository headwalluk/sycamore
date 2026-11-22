/**
 * What's installed: every folder in the helpers directory, managed (with an
 * install marker) or hand-made, and whether a managed one still matches what
 * was installed.
 */

import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { hashFiles, readComponentFolder } from "./content-hash.js";
import { parseManifest } from "./manifest.js";
import { readMarker, type InstallMarker } from "./marker.js";
import { COMPONENTS_DEFAULTS } from "../constants.js";

export interface ManagedComponent {
  kind: "managed";
  dir: string;
  marker: InstallMarker;
  /** The folder's content hash now. */
  currentHash: string;
  /** True when the files no longer match the marker's hash. */
  isModified: boolean;
}

export interface LocalHelper {
  kind: "local";
  dir: string;
  slug: string;
}

export type InstalledEntry = ManagedComponent | LocalHelper;

/** The folder's current content hash, with executables from its own manifest. */
export async function currentContentHash(dir: string): Promise<string> {
  const files = await readComponentFolder(dir);
  const manifestFile = files.find((file) => file.path === COMPONENTS_DEFAULTS.MANIFEST_FILENAME);
  const executables = manifestFile
    ? parseManifest(manifestFile.data.toString("utf-8")).executables
    : [];
  return hashFiles(files, new Set(executables)).contentHash;
}

export async function inspectFolder(dir: string, slug: string): Promise<InstalledEntry> {
  const marker = readMarker(dir);
  if (marker === null) return { kind: "local", dir, slug };
  const currentHash = await currentContentHash(dir);
  return {
    kind: "managed",
    dir,
    marker,
    currentHash,
    isModified: currentHash !== marker.content_hash,
  };
}

/** Every helper folder, sorted by name. Dot-folders (staging) are skipped. */
export async function scanInstalled(helpersRoot: string): Promise<InstalledEntry[]> {
  if (!existsSync(helpersRoot)) return [];
  const entries = await readdir(helpersRoot, { withFileTypes: true });
  const folders = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
  const result: InstalledEntry[] = [];
  for (const name of folders) {
    result.push(await inspectFolder(join(helpersRoot, name), name));
  }
  return result;
}

export function managedOnly(entries: InstalledEntry[]): ManagedComponent[] {
  return entries.filter((entry): entry is ManagedComponent => entry.kind === "managed");
}
