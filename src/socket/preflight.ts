/**
 * Pre-bind checks for the production chat-socket directory.
 *
 * Production sockets live at `/var/sycamore/<agent_user>.sock`, owned
 * `<agent>:sycamore` with mode `0660`. Two invariants must hold before
 * the daemon binds:
 *
 *   1. `/var/sycamore/` exists and is writable to the daemon's effective
 *      user (so we can create / replace the socket file).
 *   2. The daemon's user is a member of the `sycamore` POSIX group (so
 *      the directory's setgid bit causes new sockets to inherit the
 *      group, and the directory's `3775 root:sycamore` mode permits
 *      writes via the group ACL).
 *   3. The directory has the sticky bit. Every agent on the host can
 *      write to it, so without the sticky bit any one of them (or its
 *      shell) could unlink another agent's socket and bind its own in
 *      its place.
 *
 * Either failure points the operator at the one-time root setup in
 * docs/installation.md (step 2).
 *
 * Dev mode skips this entirely — the dev socket lives in
 * `${projectRoot}/var/`, which is owned by the developer.
 */

import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { dirname } from "node:path";
import { CHAT_SOCKET } from "../constants.js";
import { resolveGroupGid } from "./group.js";

export interface PreflightInputs {
  /** Resolved socket path (may be the default or a TOML override). */
  socketPath: string;
  /** Effective gids of the daemon process — typically `process.getgroups()`. */
  effectiveGids: number[];
}

/**
 * Verify the chat-socket directory and group prerequisites for a given
 * directory. Throws a descriptive error on the first failure; returns
 * silently on success. Reused by both the daemon's pre-bind check and
 * `sycamore init` (which runs the same prerequisites for production
 * setup).
 */
export function preflightChatSocketDir(dir: string, effectiveGids: number[]): void {
  let stats;
  try {
    stats = statSync(dir);
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Chat-socket directory ${dir} does not exist (${cause}). ` +
        `Run the one-time root setup (docs/installation.md, step 2): groupadd sycamore; mkdir -p ${dir}; ` +
        `chown root:sycamore ${dir}; chmod 3775 ${dir}; usermod -aG sycamore <agent_user>.`,
      { cause: err },
    );
  }
  if (!stats.isDirectory()) {
    throw new Error(`Chat-socket location ${dir} is not a directory.`);
  }

  const hasStickyBit = (stats.mode & CHAT_SOCKET.STICKY_BIT) !== 0;
  if (!hasStickyBit) {
    throw new Error(
      `Chat-socket directory ${dir} is missing the sticky bit, so any agent on this host ` +
        `could remove another agent's socket. As root: chmod 3775 ${dir}`,
    );
  }

  try {
    accessSync(dir, fsConstants.W_OK);
  } catch (error) {
    throw new Error(
      `Chat-socket directory ${dir} is not writable by this user. ` +
        `Verify it is mode 3775 owned root:sycamore and that this user is in the sycamore group.`,
      { cause: error },
    );
  }

  let groupGid;
  try {
    groupGid = resolveGroupGid(CHAT_SOCKET.GROUP_NAME);
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(
      `POSIX group "${CHAT_SOCKET.GROUP_NAME}" does not exist on this host (${cause}). ` +
        `Create it via 'sudo groupadd ${CHAT_SOCKET.GROUP_NAME}' as part of the one-time root setup.`,
      { cause: err },
    );
  }

  if (!effectiveGids.includes(groupGid)) {
    throw new Error(
      `This user is not a member of the "${CHAT_SOCKET.GROUP_NAME}" group (gid ${groupGid}). ` +
        `Run 'sudo usermod -aG ${CHAT_SOCKET.GROUP_NAME} <agent_user>' from an account with sudo, ` +
        `then have the agent user log out and back in for the new membership to take effect.`,
    );
  }
}

/**
 * Verify the chat-socket directory and group prerequisites for a
 * resolved socket path. Throws a descriptive error on the first
 * failure; returns silently on success.
 *
 * Only runs the strict `/var/sycamore/` checks when the resolved socket
 * path actually lives under `/var/sycamore/`. Operators who set a
 * `[chat].socket_path` override pointing somewhere else (e.g. a custom
 * directory under their own home) own their own setup.
 */
export function preflightChatSocket(inputs: PreflightInputs): void {
  const dir = dirname(inputs.socketPath);
  if (dir !== CHAT_SOCKET.DIR_PROD) return;
  preflightChatSocketDir(dir, inputs.effectiveGids);
}
