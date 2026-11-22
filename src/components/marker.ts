/**
 * The install marker, `.sycamore-component.json`, inside every component
 * installed from the hub. It's what makes a folder managed, and the only
 * record of what's installed: there's no database table to drift out of step
 * with the folder. Never part of the content hash.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { COMPONENTS_DEFAULTS } from "../constants.js";
import { atomicWriteFileSync } from "../lib/atomic-write.js";

export interface InstallMarker {
  hub: string;
  type: string;
  slug: string;
  version: string;
  content_hash: string;
  pinned: boolean;
  installed_at: string;
}

export function markerPath(dir: string): string {
  return join(dir, COMPONENTS_DEFAULTS.MARKER_FILENAME);
}

/** The folder's marker, or null when it has none (a hand-made helper). */
export function readMarker(dir: string): InstallMarker | null {
  const path = markerPath(dir);
  if (!existsSync(path)) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${String(err)}`, { cause: err });
  }
  const fields = raw as Partial<InstallMarker>;
  const isComplete =
    typeof fields.hub === "string" &&
    typeof fields.type === "string" &&
    typeof fields.slug === "string" &&
    typeof fields.version === "string" &&
    typeof fields.content_hash === "string" &&
    typeof fields.installed_at === "string";
  if (!isComplete) {
    throw new Error(`${path} is missing fields; reinstall the component to rewrite it`);
  }
  return { ...(fields as InstallMarker), pinned: fields.pinned === true };
}

export function writeMarker(dir: string, marker: InstallMarker): void {
  atomicWriteFileSync(markerPath(dir), `${JSON.stringify(marker, null, 2)}\n`);
}
