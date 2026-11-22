/**
 * The attachment store (M59): files the agent attaches to a chat reply.
 *
 * `attachFile` checks a file the agent named, copies it into
 * `<data>/attachments/<conversation-id>/` under a name that never overwrites
 * anything, hashes the copy and records it. The copy is what was offered, so
 * a link in history keeps working after the agent moves or edits the
 * original. `readAttachment` serves a copy back to a client, after checking
 * the conversation, the expiry and the hash. `pruneExpiredAttachments`
 * deletes copies past their expiry and keeps the rows, so history can still
 * show the file as expired.
 *
 * Refusals come back as values with wording the model (or the person) can act
 * on; anything unexpected, such as a full disk or a database failure, throws.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import { basename, join } from "node:path";
import type { Knex } from "knex";
import { isPathInside } from "../config/backup.js";
import { ATTACHMENT_LIMITS, MILLIS_PER_DAY } from "../constants.js";
import { log } from "../lib/log.js";
import type { AttachmentInfo } from "../socket/types.js";
import { cleanUploadFilename, numberedFilename, uploadExtension } from "../uploads/filename.js";
import { formatFileSize } from "../uploads/size.js";
import { ATTACHMENT_MIME_TYPES, attachmentMimeType } from "./types.js";

export interface AttachmentPolicy {
  maxBytes: number;
  extensions: readonly string[];
  retentionDays: number;
  maxPerConversation: number;
}

export interface AttachmentPaths {
  /** `<data>/attachments/`. */
  store: string;
  /**
   * Directories nothing may be attached from: the data directory, the
   * Sycamore root and `~/.ssh/`. They hold secrets, config, the database and
   * the copies themselves.
   */
  protectedDirs: readonly string[];
}

export interface AttachRequest {
  conversationId: string;
  turnId: string;
  /** Absolute path, already resolved from what the agent gave. */
  path: string;
  /** The name the person sees. Defaults to the file's own name. */
  filename?: string;
}

export type AttachOutcome =
  | { status: "attached"; attachment: AttachmentInfo }
  | { status: "refused"; code: string; message: string };

export type ReadOutcome =
  | { status: "ok"; attachment: AttachmentInfo; bytes: Buffer }
  | { status: "refused"; message: string };

interface AttachmentRow {
  id: string;
  conversation_id: string;
  turn_id: string;
  original_path: string;
  stored_path: string;
  filename: string;
  mime: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
  expires_at: string;
  deleted_at: string | null;
}

/** Conversation ids become folder names, so they must be plain. */
const SAFE_FOLDER_NAME = /^[A-Za-z0-9_-]+$/;
/** Give up looking for a free `name (n).ext` after this many tries. */
const MAX_NAME_ATTEMPTS = 1000;

function refuse(code: string, message: string): AttachOutcome {
  return { status: "refused", code, message };
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === code;
}

function toInfo(row: AttachmentRow, now: Date): AttachmentInfo {
  const isExpired = row.deleted_at !== null || row.expires_at <= now.toISOString();
  return {
    id: row.id,
    filename: row.filename,
    mime: row.mime,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    expires_at: row.expires_at,
    expired: isExpired,
  };
}

/**
 * Copy `sourcePath` to `folder/<name>`, or `<name (2)>` and so on, never
 * replacing anything. An exclusive copy makes the check and the write one step.
 */
async function copyWithoutOverwriting(
  sourcePath: string,
  folder: string,
  filename: string,
): Promise<{ storedPath: string; storedName: string }> {
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
    const storedName = numberedFilename(filename, attempt);
    const storedPath = join(folder, storedName);
    try {
      await copyFile(sourcePath, storedPath, fsConstants.COPYFILE_EXCL);
      return { storedPath, storedName };
    } catch (err) {
      if (isErrnoCode(err, "EEXIST")) continue;
      log.error("attachments: copy into the store failed, removing the partial file", {
        storedPath,
      });
      await rm(storedPath, { force: true });
      throw err;
    }
  }
  throw new Error(`no free name for ${filename} in ${folder} after ${MAX_NAME_ATTEMPTS} tries`);
}

function sha256Of(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Attach a file to the reply being written in `request.turnId`. Refusals
 * (missing, too big, wrong type, protected place, too many) come back as
 * `refused` with a message for the model.
 */
export async function attachFile(
  db: Knex,
  request: AttachRequest,
  policy: AttachmentPolicy,
  paths: AttachmentPaths,
  now: Date = new Date(),
): Promise<AttachOutcome> {
  if (!SAFE_FOLDER_NAME.test(request.conversationId)) {
    throw new Error(`conversation id "${request.conversationId}" can't be used as a folder name`);
  }
  const context = { conversationId: request.conversationId, path: request.path };

  // Resolve symlinks first, so a link into ~/.ssh is caught like the real path.
  let realPath: string;
  try {
    realPath = await realpath(request.path);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      return refuse("not_found", `There's no file at ${request.path}.`);
    }
    throw err;
  }

  const protectedDir = paths.protectedDirs.find(
    (dir) => isPathInside(realPath, dir) || isPathInside(request.path, dir),
  );
  if (protectedDir !== undefined) {
    log.warn("attachments: refused a file in a protected directory", {
      ...context,
      realPath,
      protectedDir,
    });
    return refuse(
      "protected_path",
      `Files under ${protectedDir} can't be attached. That's where secrets, config and Sycamore's own data live.`,
    );
  }

  const sourceStat = await stat(realPath);
  if (!sourceStat.isFile()) {
    return refuse("not_a_file", `${request.path} isn't a regular file.`);
  }

  const sourceExtension = uploadExtension(realPath);
  const shownName = cleanUploadFilename(request.filename ?? basename(request.path));
  const shownExtension = uploadExtension(shownName);
  const allowed = policy.extensions.join(", ");
  const isAllowedSource = policy.extensions.includes(sourceExtension);
  if (!isAllowedSource) {
    const what =
      sourceExtension.length > 0 ? `.${sourceExtension} files` : "files without an extension";
    log.info("attachments: refused a file type", { ...context, extension: sourceExtension });
    return refuse("type_not_allowed", `You can't attach ${what}. Allowed: ${allowed}.`);
  }
  // The shown name can't change what the file is: `page.html` shown as
  // `page.png` would go out labelled as an image.
  const isSameType =
    policy.extensions.includes(shownExtension) &&
    ATTACHMENT_MIME_TYPES[shownExtension] === ATTACHMENT_MIME_TYPES[sourceExtension];
  if (!isSameType) {
    log.info("attachments: refused a name that changes the file type", {
      ...context,
      filename: shownName,
    });
    return refuse(
      "filename_type_mismatch",
      `The name "${shownName}" doesn't match the file's type (.${sourceExtension}). Keep the same extension.`,
    );
  }

  if (sourceStat.size === 0) {
    return refuse("empty_file", `${request.path} is empty.`);
  }
  if (sourceStat.size > policy.maxBytes) {
    log.info("attachments: refused a file over the size cap", {
      ...context,
      sizeBytes: sourceStat.size,
    });
    return refuse(
      "too_big",
      `That file is ${formatFileSize(sourceStat.size)}; the most you can attach is ${formatFileSize(policy.maxBytes)}.`,
    );
  }

  const liveCount = await countLiveAttachments(db, request.conversationId, now);
  if (liveCount >= policy.maxPerConversation) {
    log.warn("attachments: per-conversation cap reached", {
      ...context,
      live: liveCount,
      limit: policy.maxPerConversation,
    });
    return refuse(
      "conversation_limit",
      `This conversation already has ${liveCount} attachments, which is the limit. ` +
        "Older ones are deleted after a few days.",
    );
  }

  const folder = join(paths.store, request.conversationId);
  await mkdir(folder, { recursive: true, mode: ATTACHMENT_LIMITS.DIR_MODE });
  const { storedPath, storedName } = await copyWithoutOverwriting(realPath, folder, shownName);

  try {
    await chmod(storedPath, ATTACHMENT_LIMITS.FILE_MODE);
    // Hash and size the copy, not the source: the source could change between
    // the checks above and the copy.
    const bytes = await readFile(storedPath);
    if (bytes.length > policy.maxBytes || bytes.length === 0) {
      log.warn("attachments: the file changed size while it was copied", {
        ...context,
        sizeBytes: bytes.length,
      });
      await rm(storedPath, { force: true });
      return refuse(
        "changed_while_copying",
        "The file changed while it was being attached. Try again.",
      );
    }

    const row: AttachmentRow = {
      id: `${ATTACHMENT_LIMITS.ID_PREFIX}${randomUUID()}`,
      conversation_id: request.conversationId,
      turn_id: request.turnId,
      original_path: realPath,
      stored_path: storedPath,
      filename: storedName,
      mime: attachmentMimeType(shownExtension),
      size_bytes: bytes.length,
      sha256: sha256Of(bytes),
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + policy.retentionDays * MILLIS_PER_DAY).toISOString(),
      deleted_at: null,
    };
    await db("attachments").insert(row);
    log.info("attachments: file attached", {
      ...context,
      attachmentId: row.id,
      filename: row.filename,
      sizeBytes: row.size_bytes,
    });
    return { status: "attached", attachment: toInfo(row, now) };
  } catch (err) {
    // An unrecorded copy would sit in the store with nothing pointing at it.
    log.error("attachments: couldn't record a copied file, removing it", {
      ...context,
      storedPath,
    });
    await rm(storedPath, { force: true });
    throw err;
  }
}

/** Attachments in a conversation whose copies haven't expired. */
export async function countLiveAttachments(
  db: Knex,
  conversationId: string,
  now: Date = new Date(),
): Promise<number> {
  const row = (await db("attachments")
    .where("conversation_id", conversationId)
    .whereNull("deleted_at")
    .where("expires_at", ">", now.toISOString())
    .count({ count: "*" })
    .first()) as { count: number | string } | undefined;
  return Number(row?.count ?? 0);
}

/**
 * The attachments of each of `turnIds`, oldest first within a turn. Turns
 * with none are absent from the map.
 */
export async function listAttachmentsForTurns(
  db: Knex,
  turnIds: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, AttachmentInfo[]>> {
  const byTurn = new Map<string, AttachmentInfo[]>();
  if (turnIds.length === 0) return byTurn;

  const rows = (await db("attachments")
    .whereIn("turn_id", [...turnIds])
    .orderBy("created_at", "asc")
    .orderBy("id", "asc")) as AttachmentRow[];
  for (const row of rows) {
    byTurn.set(row.turn_id, [...(byTurn.get(row.turn_id) ?? []), toInfo(row, now)]);
  }
  return byTurn;
}

/**
 * Read an attachment for a client. The conversation must match, the copy must
 * not have expired, and its hash must match the one recorded when it was
 * attached. Refusals carry wording the client can show as it is.
 */
export async function readAttachment(
  db: Knex,
  conversationId: string,
  attachmentId: string,
  now: Date = new Date(),
): Promise<ReadOutcome> {
  const row = (await db("attachments").where("id", attachmentId).first()) as
    AttachmentRow | undefined;
  // Another conversation's attachment gets the same answer as a missing one.
  if (row === undefined || row.conversation_id !== conversationId) {
    log.info("attachments: fetch for an unknown attachment", { conversationId, attachmentId });
    return { status: "refused", message: "That attachment wasn't found." };
  }

  const info = toInfo(row, now);
  if (info.expired) {
    return {
      status: "refused",
      message: `${row.filename} has expired and is no longer available.`,
    };
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(row.stored_path);
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) throw err;
    log.warn("attachments: the stored copy is missing before its expiry", {
      attachmentId,
      storedPath: row.stored_path,
    });
    return { status: "refused", message: `${row.filename} is no longer available.` };
  }

  const actualSha256 = sha256Of(bytes);
  if (actualSha256 !== row.sha256) {
    log.warn("attachments: refused a copy that changed after it was attached", {
      attachmentId,
      storedPath: row.stored_path,
      expected: row.sha256,
      actual: actualSha256,
    });
    return {
      status: "refused",
      message: `${row.filename} has changed since it was attached, so it wasn't sent.`,
    };
  }

  return { status: "ok", attachment: info, bytes };
}

export interface PruneSummary {
  removed: number;
  /** Rows whose copy was already gone. */
  missing: number;
  emptyFoldersRemoved: number;
}

/**
 * Delete copies past their expiry and mark their rows, then remove empty
 * conversation folders. Rows are kept so history can show "expired". Run at
 * daemon startup, once a day after, and by `sycamore attachments prune`.
 */
export async function pruneExpiredAttachments(
  db: Knex,
  storeDir: string,
  now: Date = new Date(),
): Promise<PruneSummary> {
  const nowIso = now.toISOString();
  const expired = (await db("attachments")
    .whereNull("deleted_at")
    .where("expires_at", "<=", nowIso)
    .select("id", "stored_path")) as Pick<AttachmentRow, "id" | "stored_path">[];

  let removed = 0;
  let missing = 0;
  for (const row of expired) {
    const isInStore = isPathInside(row.stored_path, storeDir);
    if (!isInStore) {
      throw new Error(
        `attachment ${row.id} points outside the store (${row.stored_path}); refusing to delete it`,
      );
    }
    try {
      await rm(row.stored_path);
      removed++;
    } catch (err) {
      if (!isErrnoCode(err, "ENOENT")) throw err;
      log.warn("attachments: an expired copy was already gone", {
        attachmentId: row.id,
        storedPath: row.stored_path,
      });
      missing++;
    }
    await db("attachments").where("id", row.id).update({ deleted_at: nowIso });
  }

  const emptyFoldersRemoved = await removeEmptyFolders(storeDir);
  if (expired.length > 0 || emptyFoldersRemoved > 0) {
    log.info("attachments: pruned expired copies", { removed, missing, emptyFoldersRemoved });
  }
  return { removed, missing, emptyFoldersRemoved };
}

async function removeEmptyFolders(storeDir: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(storeDir, { withFileTypes: true });
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) return 0;
    throw err;
  }

  let removedCount = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const folder = join(storeDir, entry.name);
    const contents = await readdir(folder);
    if (contents.length > 0) continue;
    await rmdir(folder);
    removedCount++;
  }
  return removedCount;
}

/** Create the store (mode 0700) if it isn't there. Called at daemon startup. */
export async function prepareAttachmentStore(dataDir: string): Promise<string> {
  const store = join(dataDir, ATTACHMENT_LIMITS.SUBDIR);
  await mkdir(store, { recursive: true, mode: ATTACHMENT_LIMITS.DIR_MODE });
  await chmod(store, ATTACHMENT_LIMITS.DIR_MODE);
  return store;
}
