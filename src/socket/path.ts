/**
 * Chat socket path resolution.
 *
 * Resolution order (first match wins):
 *
 *   1. Explicit override (e.g. `[chat].socket_path` in sycamore.toml,
 *      or the chat CLI's `--socket` flag). Tilde expansion is the
 *      caller's responsibility; this function only resolves relative
 *      paths against the process cwd.
 *   2. Production default: `/var/sycamore/${agentUser}.sock` — the
 *      shared, group-owned (`sycamore`) directory the operator sets up
 *      once at install time. The directory is `3775 root:sycamore` so
 *      every agent's socket inherits the `sycamore` group automatically.
 *   3. Development default: `${projectRoot}/var/${agentUser}.sock` —
 *      mirrors the dev-mode database placement (`./var/sycamore.sqlite`)
 *      and keeps the socket out of `~/.sycamore/`. One socket per
 *      developer username, so multiple checkouts on the same host don't
 *      collide.
 *
 * The function is pure so the resolution order is straightforward to test.
 */

import { resolve } from "node:path";
import { CHAT_SOCKET, type NodeEnvironment } from "../constants.js";

export interface ChatSocketPathInputs {
  /**
   * Explicit override (TOML `[chat].socket_path` or CLI `--socket`).
   * Undefined / blank falls through to the env-based default.
   */
  explicit: string | undefined;
  /** Node environment. */
  nodeEnv: NodeEnvironment;
  /** Resolved project root, used for the dev default. */
  projectRoot: string;
  /**
   * Username of the agent the socket belongs to. The socket file is
   * named `${agentUser}.sock` so multiple agents on one host don't
   * collide and operators can list them via `ls /var/sycamore/`.
   */
  agentUser: string;
}

export function resolveChatSocketPath(inputs: ChatSocketPathInputs): string {
  const { explicit, nodeEnv, projectRoot, agentUser } = inputs;

  if (explicit && explicit.trim().length > 0) {
    return resolve(explicit);
  }

  const filename = `${agentUser}.sock`;
  if (nodeEnv === "development") {
    return resolve(projectRoot, "var", filename);
  }
  return resolve(CHAT_SOCKET.DIR_PROD, filename);
}
