/**
 * Claiming the chat-socket path at daemon startup.
 *
 * A socket file left at the configured path is usually stale, from a
 * daemon that crashed. But it might belong to a daemon that's still
 * running (a second start of the same agent), or not be a socket at all.
 * Unlinking blindly would cut the live daemon off from new clients, and
 * startup recovery would then treat that daemon's in-flight turns,
 * triggers and programs as abandoned.
 *
 * So before the daemon recovers anything or binds, it checks what's at
 * the path and removes it only when it's this user's socket with nobody
 * listening.
 */

import { lstatSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { log } from "../lib/log.js";
import { CHAT_SOCKET } from "../constants.js";

/** What a connect attempt to an existing socket found. */
type ProbeOutcome = "listening" | "stale";

function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = (err as { code: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function probeSocket(socketPath: string, timeoutMs: number): Promise<ProbeOutcome> {
  return new Promise((resolve, reject) => {
    const probe = createConnection(socketPath);
    const timer = setTimeout(() => {
      probe.destroy();
      // Something accepted the path but didn't complete a connect in
      // time. Treat it as live: refusing to start is the safe answer.
      resolve("listening");
    }, timeoutMs);

    probe.once("connect", () => {
      clearTimeout(timer);
      probe.destroy();
      resolve("listening");
    });
    probe.once("error", (err) => {
      clearTimeout(timer);
      const code = errorCode(err);
      const isStale = code === "ECONNREFUSED" || code === "ENOENT";
      if (isStale) {
        resolve("stale");
        return;
      }
      reject(err);
    });
  });
}

/**
 * Make sure the daemon may bind `socketPath`: nothing there, or a stale
 * socket owned by this user (which is removed). Throws when the path is
 * something else, belongs to another user, or a daemon is listening on it.
 */
export async function claimSocketPath(
  socketPath: string,
  timeoutMs: number = CHAT_SOCKET.LIVE_PROBE_TIMEOUT_MS,
): Promise<void> {
  let stats;
  try {
    stats = lstatSync(socketPath);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return;
    throw err;
  }

  if (!stats.isSocket()) {
    throw new Error(
      `${socketPath} exists and isn't a socket. Refusing to remove it; move it aside and start again.`,
    );
  }
  const ownUid = process.getuid?.();
  const isOwnSocket = ownUid === undefined || stats.uid === ownUid;
  if (!isOwnSocket) {
    throw new Error(
      `${socketPath} belongs to uid ${stats.uid}, not this user. Refusing to remove another user's socket.`,
    );
  }

  const outcome = await probeSocket(socketPath, timeoutMs);
  if (outcome === "listening") {
    throw new Error(
      `Another Sycamore daemon is already listening on ${socketPath}. Stop it before starting this one.`,
    );
  }

  unlinkSync(socketPath);
  log.info("chat socket: removed a stale socket left by a previous run", { path: socketPath });
}
