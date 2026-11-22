/**
 * Resolve a POSIX group name to its GID by reading `/etc/group`.
 *
 * Node ships no `getgrnam()` binding, so we parse the file directly.
 * `/etc/group` is a plain-text POSIX file with one record per line
 * in the form `name:passwd:gid:members`. This is portable across
 * Linux and macOS; on macOS, network-directory-service groups that
 * are not mirrored into `/etc/group` will not be found, but stock
 * local groups like `users` and `staff` always are.
 *
 * Fails loudly — a configured-but-unresolvable group is a startup
 * misconfiguration, not a recoverable condition.
 */

import { readFileSync } from "node:fs";

const GROUP_FILE_PATH = "/etc/group";

export function resolveGroupGid(groupName: string, groupFilePath = GROUP_FILE_PATH): number {
  const trimmed = groupName.trim();
  if (trimmed.length === 0) {
    throw new Error("resolveGroupGid called with empty group name");
  }

  const contents = readFileSync(groupFilePath, "utf8");
  for (const line of contents.split("\n")) {
    if (line.length === 0 || line.startsWith("#")) continue;
    const fields = line.split(":");
    if (fields.length < 3) continue;
    if (fields[0] !== trimmed) continue;
    const gid = Number(fields[2]);
    if (!Number.isInteger(gid) || gid < 0) {
      throw new Error(`group "${trimmed}" has invalid gid "${fields[2]}" in ${groupFilePath}`);
    }
    return gid;
  }

  throw new Error(`group "${trimmed}" not found in ${groupFilePath}`);
}
