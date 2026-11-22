/**
 * Shared path resolution for filesystem tools.
 *
 * All filesystem tools (file_read, file_list, file_stat, glob, grep)
 * resolve user-supplied paths the same way:
 *   - Absolute paths: used as-is.
 *   - ~/... paths: tilde expanded to the user's home directory.
 *   - Relative paths: resolved from the user's home directory.
 *
 * This module centralises that logic so it's consistent across tools
 * and tested once.
 */

import { resolve } from "node:path";
import { homedir } from "node:os";
import { expandPath } from "../directories.js";

/**
 * Resolve a user-supplied path to an absolute path.
 *
 * - `/absolute/path` → used as-is
 * - `~/relative` → tilde expanded to home directory
 * - `relative/path` → resolved from home directory
 */
export function resolveToolPath(inputPath: string): string {
  const home = homedir();

  if (inputPath === "~" || inputPath.startsWith("~/")) {
    return expandPath(inputPath, home);
  }

  if (inputPath.startsWith("/")) {
    return inputPath;
  }

  return resolve(home, inputPath);
}
