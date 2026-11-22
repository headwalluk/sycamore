/**
 * Where components live: installed helpers in the helpers directory, and the
 * release cache, replaced folders and the lock under `<data>/components/`.
 */

import { join } from "node:path";

import { COMPONENTS_DEFAULTS } from "../constants.js";
import { loadTomlConfig } from "../config/toml.js";
import { applyLegacyProjectsAlias, resolveDirectories } from "../directories.js";

export interface ComponentPaths {
  /** Where `helper` components are installed: `[directories] helpers`. */
  helpersRoot: string;
  /** `<data>/components/cache/<type>/<slug>/<slug>-<version>.zip` */
  cacheRoot: string;
  /** Folders moved aside by `--replace`, `remove` and `--discard-local`. */
  replacedRoot: string;
  lockPath: string;
}

/** The paths as the daemon resolves them, TOML overrides included. */
export function resolveComponentPaths(): ComponentPaths {
  const preliminary = resolveDirectories();
  const toml = loadTomlConfig(`${preliminary.sycamore}/sycamore.toml`);
  const { overrides } = applyLegacyProjectsAlias(toml.directories, toml.tasks.workspace_root);
  const directories = resolveDirectories(overrides);
  return componentPathsFor(directories.helpers, directories.data);
}

export function componentPathsFor(helpersRoot: string, dataDir: string): ComponentPaths {
  const componentsDir = join(dataDir, COMPONENTS_DEFAULTS.DATA_SUBDIR);
  return {
    helpersRoot,
    cacheRoot: join(componentsDir, COMPONENTS_DEFAULTS.CACHE_SUBDIR),
    replacedRoot: join(componentsDir, COMPONENTS_DEFAULTS.REPLACED_SUBDIR),
    lockPath: join(componentsDir, COMPONENTS_DEFAULTS.LOCK_FILENAME),
  };
}

export function cachedAssetPath(
  paths: ComponentPaths,
  type: string,
  slug: string,
  version: string,
): string {
  return join(paths.cacheRoot, type, slug, `${slug}-${version}.zip`);
}
