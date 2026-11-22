/**
 * `component.json`: what is specific to a helper, inside its folder and part of
 * its content hash. The hub checks the same rules on upload.
 *
 *   { "type": "helper", "slug": "email-maildir", "version": "1.0.0",
 *     "executables": ["bin/maildir-search"],
 *     "requires": { "commands": [], "npm": [], "pip": [] } }
 */

import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { COMPONENTS_DEFAULTS } from "../constants.js";
import { readComponentFolder } from "./content-hash.js";
import { isValidVersion } from "./version.js";

/**
 * The `requires` keys a manifest may use. `commands` (executables that must be
 * on the PATH) is the one that matters; `npm` and `pip` name packages. There's
 * deliberately no `apt` or other OS package manager: that would tie helpers to
 * one distribution (decided 2026-10-05).
 */
export const REQUIRES_KEYS = ["commands", "npm", "pip"] as const;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

export interface ComponentManifest {
  type: string;
  slug: string;
  version: string;
  executables: string[];
  requires: Record<string, string[]>;
}

export function isValidSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/** Parses and checks a manifest, throwing with every problem it finds. */
export function parseManifest(text: string): ComponentManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${COMPONENTS_DEFAULTS.MANIFEST_FILENAME} is not valid JSON: ${String(err)}`, {
      cause: err,
    });
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${COMPONENTS_DEFAULTS.MANIFEST_FILENAME} must be a JSON object`);
  }
  const fields = raw as Record<string, unknown>;
  const problems: string[] = [];

  const isStringList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === "string");

  if (fields.type !== COMPONENTS_DEFAULTS.HELPER_TYPE) {
    problems.push(`type must be "${COMPONENTS_DEFAULTS.HELPER_TYPE}"`);
  }
  if (typeof fields.slug !== "string" || !isValidSlug(fields.slug)) {
    problems.push("slug must be 3-64 characters of a-z, 0-9 and -, not starting or ending with -");
  }
  if (typeof fields.version !== "string" || !isValidVersion(fields.version)) {
    problems.push("version must be MAJOR.MINOR.PATCH, such as 1.0.0");
  }
  if (fields.executables !== undefined && !isStringList(fields.executables)) {
    problems.push("executables must be a list of paths");
  }

  const requires: Record<string, string[]> = {};
  if (fields.requires !== undefined) {
    const isObject =
      typeof fields.requires === "object" &&
      fields.requires !== null &&
      !Array.isArray(fields.requires);
    if (!isObject) {
      problems.push("requires must be an object");
    } else {
      for (const [key, value] of Object.entries(fields.requires as Record<string, unknown>)) {
        if (!(REQUIRES_KEYS as readonly string[]).includes(key)) {
          problems.push(`requires.${key} is not one of ${REQUIRES_KEYS.join(", ")}`);
        } else if (!isStringList(value)) {
          problems.push(`requires.${key} must be a list of names`);
        } else {
          requires[key] = value;
        }
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`${COMPONENTS_DEFAULTS.MANIFEST_FILENAME}: ${problems.join("; ")}`);
  }
  return {
    type: fields.type as string,
    slug: fields.slug as string,
    version: fields.version as string,
    executables: (fields.executables as string[] | undefined) ?? [],
    requires,
  };
}

/** Reads the manifest of a component folder, or throws if there isn't one. */
export async function readManifest(dir: string): Promise<ComponentManifest> {
  const path = join(dir, COMPONENTS_DEFAULTS.MANIFEST_FILENAME);
  if (!existsSync(path)) {
    throw new Error(
      `${path} doesn't exist. Run \`sycamore components publish --init ${dir}\` to write a starter.`,
    );
  }
  return parseManifest(await readFile(path, "utf-8"));
}

/**
 * Writes a starter manifest: the slug from the folder's name, the first
 * version, the files with an executable bit as `executables`, and empty
 * `requires`. Refuses to overwrite an existing manifest.
 */
export async function writeStarterManifest(dir: string): Promise<ComponentManifest> {
  const path = join(dir, COMPONENTS_DEFAULTS.MANIFEST_FILENAME);
  if (existsSync(path)) {
    throw new Error(`${path} already exists; edit it by hand`);
  }
  const slug = basename(dir);
  if (!isValidSlug(slug)) {
    throw new Error(
      `The folder name "${slug}" can't be a slug: use 3-64 characters of a-z, 0-9 and -. Rename the folder first.`,
    );
  }

  const files = await readComponentFolder(dir);
  const executables: string[] = [];
  for (const file of files) {
    const stats = await stat(join(dir, file.path));
    const isExecutable = (stats.mode & 0o111) !== 0;
    if (isExecutable) executables.push(file.path);
  }

  const manifest: ComponentManifest = {
    type: COMPONENTS_DEFAULTS.HELPER_TYPE,
    slug,
    version: COMPONENTS_DEFAULTS.INITIAL_VERSION,
    executables: executables.sort(),
    requires: Object.fromEntries(REQUIRES_KEYS.map((key) => [key, []])),
  };
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
