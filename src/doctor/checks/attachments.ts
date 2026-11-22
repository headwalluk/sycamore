/**
 * Attachment checks (M59): old files in the attachment store.
 *
 * The daemon deletes attached copies once they expire, at startup and once a
 * day. A copy much older than `[attachments] retention_days` means that
 * prune isn't running. Attachments switched off with copies still in the
 * store means nothing will ever prune them. With the database to hand, doctor
 * also reports files with no record and records whose copy has gone early;
 * neither should happen.
 *
 * Read-only: the store is listed and SQLite is opened read-only.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { ATTACHMENT_LIMITS, ATTACHMENTS_DEFAULTS, MILLIS_PER_DAY } from "../../constants.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";
import { sqlitePathFor } from "./database.js";

const PRUNE_FIX = "sycamore attachments prune";
const ATTACHMENTS_TABLE = "attachments";

export interface StoredFile {
  path: string;
  mtimeMs: number;
}

export interface AttachmentRecord {
  id: string;
  stored_path: string;
  expires_at: string;
  deleted_at: string | null;
}

export interface AttachmentCheckInputs {
  isEnabled: boolean;
  retentionDays: number;
  now: Date;
  files: readonly StoredFile[];
  /** `undefined` when the database couldn't be read; the record checks are skipped. */
  records: readonly AttachmentRecord[] | undefined;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function attachmentResults(inputs: AttachmentCheckInputs): CheckResult[] {
  const { files, now } = inputs;
  if (!inputs.isEnabled) {
    if (files.length === 0) {
      return [{ status: CHECK_STATUS.ok, message: "attachments are off and the store is empty" }];
    }
    return [
      {
        status: CHECK_STATUS.warn,
        message: `attachments are off, but ${plural(files.length, "attached copy is", "attached copies are")} still in the store, and the daemon only prunes them while attachments are on`,
        fix: `${PRUNE_FIX} (it deletes the expired ones)`,
      },
    ];
  }

  const results: CheckResult[] = [];
  const staleDays = inputs.retentionDays + ATTACHMENT_LIMITS.DOCTOR_GRACE_DAYS;
  const staleBefore = now.getTime() - staleDays * MILLIS_PER_DAY;
  const staleFiles = files.filter((file) => file.mtimeMs < staleBefore);
  if (staleFiles.length > 0) {
    results.push({
      status: CHECK_STATUS.warn,
      message: `${plural(staleFiles.length, "attached copy is", "attached copies are")} more than ${staleDays} days old, so the daily prune isn't running`,
      fix: `${PRUNE_FIX}; if they come back, look for "attachments: daily prune failed" in the daemon's log`,
    });
  }

  if (inputs.records !== undefined) {
    const recordedPaths = new Set(inputs.records.map((record) => record.stored_path));
    const unrecorded = files.filter((file) => !recordedPaths.has(file.path));
    if (unrecorded.length > 0) {
      results.push({
        status: CHECK_STATUS.warn,
        message: `${plural(unrecorded.length, "file", "files")} in the attachment store with no record, which nothing will ever serve or prune: ${unrecorded.map((file) => file.path).join(", ")}`,
        fix: "delete them by hand",
      });
    }

    const storedPaths = new Set(files.map((file) => file.path));
    const nowIso = now.toISOString();
    const lostEarly = inputs.records.filter(
      (record) =>
        record.deleted_at === null &&
        record.expires_at > nowIso &&
        !storedPaths.has(record.stored_path),
    );
    if (lostEarly.length > 0) {
      results.push({
        status: CHECK_STATUS.warn,
        message: `${plural(lostEarly.length, "attachment has", "attachments have")} lost its copy before it expired, so fetching it fails: ${lostEarly.map((record) => record.id).join(", ")}`,
      });
    }
  }

  if (results.length === 0) {
    results.push({
      status: CHECK_STATUS.ok,
      message: `no stale attachments (${plural(files.length, "copy", "copies")} in the store)`,
    });
  }
  return results;
}

/** Every file one level down in the store's conversation folders. */
export function listStoredFiles(store: string): StoredFile[] {
  if (!existsSync(store)) return [];
  const files: StoredFile[] = [];
  for (const folder of readdirSync(store, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const folderPath = join(store, folder.name);
    for (const entry of readdirSync(folderPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(folderPath, entry.name);
      files.push({ path, mtimeMs: statSync(path).mtimeMs });
    }
  }
  return files;
}

/** The attachment rows, or `undefined` when there's no table yet (migration pending). */
function readRecords(dbPath: string): AttachmentRecord[] | undefined {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(ATTACHMENTS_TABLE);
    if (!hasTable) return undefined;
    return db
      .prepare(`SELECT id, stored_path, expires_at, deleted_at FROM ${ATTACHMENTS_TABLE}`)
      .all() as AttachmentRecord[];
  } finally {
    db.close();
  }
}

export const attachmentsGroup: CheckGroup = {
  name: "Attachments",
  run: (ctx: DoctorContext) => {
    const parsed = ctx.toml.parsed;
    if (!parsed) {
      return [{ status: CHECK_STATUS.skipped, message: "skipped: the config didn't load" }];
    }
    const store = join(ctx.dirs.data, ATTACHMENT_LIMITS.SUBDIR);
    const dbPath = sqlitePathFor(parsed, ctx);
    const hasDatabase = dbPath !== undefined && existsSync(dbPath);
    return attachmentResults({
      isEnabled: parsed.attachments.enabled ?? ATTACHMENTS_DEFAULTS.ENABLED,
      retentionDays: parsed.attachments.retention_days ?? ATTACHMENTS_DEFAULTS.RETENTION_DAYS,
      now: new Date(),
      files: listStoredFiles(store),
      records: hasDatabase ? readRecords(dbPath) : undefined,
    });
  },
};
