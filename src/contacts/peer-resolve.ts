/**
 * Peer credential resolution for Unix socket authentication.
 *
 * Resolves a Unix socket peer's UID to a Sycamore principal via
 * the address book's posix_login identifiers:
 *
 *   socket UID → /etc/passwd username → contact_identifiers(posix_login)
 *   → contact → principal
 */

import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { resolveByIdentifier } from "./queries.js";

/**
 * Resolve a UID to a username by reading /etc/passwd.
 * Falls back to os.userInfo() for the current user's UID.
 * Returns null if the UID cannot be resolved.
 */
export function resolveUidToUsername(uid: number): string | null {
  // Fast path: if it's our own UID, use os.userInfo().
  const self = userInfo();
  if (uid === self.uid) return self.username;

  // Parse /etc/passwd for other UIDs.
  try {
    const passwd = readFileSync("/etc/passwd", "utf-8");
    for (const line of passwd.split("\n")) {
      const fields = line.split(":");
      if (fields.length >= 3 && Number(fields[2]) === uid) {
        return fields[0];
      }
    }
  } catch (err) {
    log.warn("failed to read /etc/passwd for UID resolution", { uid, error: err });
  }

  return null;
}

/** Result of resolving a socket peer to a principal. */
export interface PeerResolution {
  username: string;
  contactId: string;
  contactName: string;
  principalId: string;
}

/** Why a peer resolution failed. */
export type PeerResolutionFailure =
  | { reason: "uid_not_resolved"; uid: number }
  | { reason: "no_contact"; username: string }
  | { reason: "no_principal"; username: string; contactName: string };

/**
 * Resolve a socket peer's UID to a Sycamore principal.
 *
 * Chain: UID → username → contact_identifiers(posix_login, gateway_allowed=1)
 *        → contact → principal_id
 *
 * Returns the resolution or a failure reason for logging/error messages.
 */
export async function resolvePeerToPrincipal(
  db: Knex,
  uid: number,
): Promise<{ ok: true; result: PeerResolution } | { ok: false; failure: PeerResolutionFailure }> {
  const username = resolveUidToUsername(uid);
  if (!username) {
    return { ok: false, failure: { reason: "uid_not_resolved", uid } };
  }

  const match = await resolveByIdentifier(db, "posix_login", username);
  if (!match) {
    return { ok: false, failure: { reason: "no_contact", username } };
  }

  if (!match.contact.principal_id) {
    return {
      ok: false,
      failure: {
        reason: "no_principal",
        username,
        contactName: match.contact.display_name,
      },
    };
  }

  return {
    ok: true,
    result: {
      username,
      contactId: match.contact.id,
      contactName: match.contact.display_name,
      principalId: match.contact.principal_id,
    },
  };
}
