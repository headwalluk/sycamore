/**
 * The arrival pipeline for uploaded files (M55).
 *
 * An upload is checked (type, size, checksum), written to a staging directory
 * the agent's tools don't look at, scanned, and then either moved into
 * `~/Downloads/` under a name that never overwrites anything, moved to
 * quarantine, or dropped. Every refusal comes back with plain wording the web
 * can show as it is.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { Knex } from "knex";
import { UPLOAD_LIMITS } from "../constants.js";
import { log } from "../lib/log.js";
import { pruneFilesOlderThan } from "../lib/prune-old-files.js";
import { cleanUploadFilename, numberedFilename, uploadExtension } from "./filename.js";
import { scanFile, type ScannerSpec } from "./scanner.js";
import { formatFileSize } from "./size.js";

export const UPLOAD_SCAN_RESULT = {
  clean: "clean",
  infected: "infected",
  error: "error",
  /** Scanning is turned off (`[uploads] scan = "off"`). */
  unscanned: "unscanned",
} as const;

export type UploadScanResult = (typeof UPLOAD_SCAN_RESULT)[keyof typeof UPLOAD_SCAN_RESULT];

export interface UploadPolicy {
  maxBytes: number;
  extensions: readonly string[];
  /** `undefined` when scanning is turned off. */
  scanner: ScannerSpec | undefined;
  /** How the agent is named in refusals: "Robin accepts up to 10 MB." */
  agentName: string;
}

export interface UploadPaths {
  staging: string;
  quarantine: string;
  downloads: string;
}

export interface IncomingUpload {
  conversationId: string;
  contactId: string | null;
  principalId: string;
  filename: string;
  /** Base64, no `data:` prefix. */
  data: string;
  /** Lowercase hex SHA-256 of the decoded bytes, as the sender worked it out. */
  sha256: string;
}

export type UploadReceipt =
  | {
      status: "saved";
      uploadId: string;
      /** The name it was saved under, which may differ from what was sent. */
      filename: string;
      savedPath: string;
      sizeBytes: number;
      scanResult: UploadScanResult;
    }
  | { status: "refused"; message: string };

const STRICT_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64_GROUP_CHARS = 4;
const BASE64_GROUP_BYTES = 3;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Give up looking for a free `name (n).ext` after this many tries. */
const MAX_NAME_ATTEMPTS = 1000;
const HOURS_PER_DAY = 24;

/** The decoded size of a base64 string, without decoding it. */
function decodedLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / BASE64_GROUP_CHARS) * BASE64_GROUP_BYTES - padding;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === code;
}

/**
 * Put the staged file at `downloads/<name>`, or `<name (2)>` and so on,
 * never replacing anything. `link` fails if the name is taken, so the check
 * and the write are one step. Across filesystems, an exclusive copy does the
 * same job.
 */
async function placeWithoutOverwriting(
  stagedPath: string,
  downloadsDir: string,
  filename: string,
): Promise<{ savedPath: string; savedName: string }> {
  for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
    const savedName = numberedFilename(filename, attempt);
    const savedPath = join(downloadsDir, savedName);
    try {
      await link(stagedPath, savedPath);
      return { savedPath, savedName };
    } catch (err) {
      if (isErrnoCode(err, "EEXIST")) continue;
      if (!isErrnoCode(err, "EXDEV")) throw err;
    }

    log.debug("uploads: staging and downloads are on different filesystems, copying", {
      savedPath,
    });
    try {
      await copyFile(stagedPath, savedPath, fsConstants.COPYFILE_EXCL);
      return { savedPath, savedName };
    } catch (err) {
      // EEXIST is someone else's file: leave it. Anything else may have left
      // a partial copy of ours.
      if (isErrnoCode(err, "EEXIST")) continue;
      log.error("uploads: copy into downloads failed, removing the partial file", { savedPath });
      await rm(savedPath, { force: true });
      throw err;
    }
  }
  throw new Error(
    `no free name for ${filename} in ${downloadsDir} after ${MAX_NAME_ATTEMPTS} tries`,
  );
}

async function recordUpload(
  db: Knex,
  row: {
    id: string;
    incoming: IncomingUpload;
    filename: string;
    savedPath: string | null;
    sizeBytes: number;
    scanResult: UploadScanResult;
    createdAt: string;
  },
): Promise<void> {
  await db("uploads").insert({
    id: row.id,
    conversation_id: row.incoming.conversationId,
    contact_id: row.incoming.contactId,
    principal_id: row.incoming.principalId,
    original_filename: row.incoming.filename,
    saved_path: row.savedPath,
    size_bytes: row.sizeBytes,
    sha256: row.incoming.sha256,
    scan_result: row.scanResult,
    noted_count: 0,
    created_at: row.createdAt,
  });
}

/**
 * Receive one upload. Refusals (wrong type, too big, bad checksum, infected,
 * scanner error) come back as `refused` with a message for the person;
 * anything unexpected (a full disk, a database failure) throws.
 */
export async function receiveUpload(
  db: Knex,
  incoming: IncomingUpload,
  policy: UploadPolicy,
  paths: UploadPaths,
  now: Date = new Date(),
): Promise<UploadReceipt> {
  const filename = cleanUploadFilename(incoming.filename);
  const extension = uploadExtension(filename);
  const context = {
    conversationId: incoming.conversationId,
    contactId: incoming.contactId,
    filename,
  };

  const isAllowedType = extension.length > 0 && policy.extensions.includes(extension);
  if (!isAllowedType) {
    log.info("uploads: refused a file type", { ...context, extension });
    const what = extension.length > 0 ? `.${extension} files` : "files without an extension";
    return { status: "refused", message: `${policy.agentName} doesn't accept ${what}.` };
  }

  const isWellFormed =
    incoming.data.length % BASE64_GROUP_CHARS === 0 && STRICT_BASE64.test(incoming.data);
  if (!isWellFormed) {
    log.warn("uploads: refused data that isn't base64", context);
    return { status: "refused", message: "The file didn't arrive intact. Please try again." };
  }

  const sizeBytes = decodedLength(incoming.data);
  if (sizeBytes > policy.maxBytes) {
    log.info("uploads: refused a file over the size cap", { ...context, sizeBytes });
    return {
      status: "refused",
      message: `That file is ${formatFileSize(sizeBytes)}; ${policy.agentName} accepts up to ${formatFileSize(policy.maxBytes)}.`,
    };
  }
  if (sizeBytes === 0) {
    log.info("uploads: refused an empty file", context);
    return { status: "refused", message: "That file is empty." };
  }

  const bytes = Buffer.from(incoming.data, "base64");
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  const expectedSha256 = incoming.sha256.toLowerCase();
  const isIntact = SHA256_HEX.test(expectedSha256) && actualSha256 === expectedSha256;
  if (!isIntact) {
    log.warn("uploads: refused a file whose checksum didn't match", {
      ...context,
      expected: incoming.sha256,
      actual: actualSha256,
    });
    return { status: "refused", message: "The file didn't arrive intact. Please try again." };
  }

  const uploadId = randomUUID();
  const createdAt = now.toISOString();
  const stagedPath = join(paths.staging, uploadId);
  try {
    await writeFile(stagedPath, bytes, { mode: UPLOAD_LIMITS.FILE_MODE, flag: "wx" });
    const scanResult = await scanStaged(stagedPath, policy.scanner);

    if (scanResult.result === UPLOAD_SCAN_RESULT.infected) {
      const quarantinePath = join(paths.quarantine, `${uploadId}-${filename}`);
      await rename(stagedPath, quarantinePath);
      await chmod(quarantinePath, UPLOAD_LIMITS.FILE_MODE);
      await recordUpload(db, {
        id: uploadId,
        incoming,
        filename,
        savedPath: null,
        sizeBytes,
        scanResult: UPLOAD_SCAN_RESULT.infected,
        createdAt,
      });
      log.warn("uploads: infected file quarantined", {
        ...context,
        uploadId,
        sha256: actualSha256,
        quarantinePath,
        scanner: scanResult.detail,
      });
      return {
        status: "refused",
        message: "That file failed a virus scan and was not saved.",
      };
    }

    if (scanResult.result === UPLOAD_SCAN_RESULT.error) {
      await recordUpload(db, {
        id: uploadId,
        incoming,
        filename,
        savedPath: null,
        sizeBytes,
        scanResult: UPLOAD_SCAN_RESULT.error,
        createdAt,
      });
      log.error("uploads: virus scan failed, file not saved", {
        ...context,
        uploadId,
        error: scanResult.detail,
      });
      return {
        status: "refused",
        message:
          "The virus scanner couldn't check that file, so it was not saved. Please try again later.",
      };
    }

    await mkdir(paths.downloads, { recursive: true });
    const { savedPath, savedName } = await placeWithoutOverwriting(
      stagedPath,
      paths.downloads,
      filename,
    );
    try {
      await chmod(savedPath, UPLOAD_LIMITS.FILE_MODE);
      await recordUpload(db, {
        id: uploadId,
        incoming,
        filename: savedName,
        savedPath,
        sizeBytes,
        scanResult: scanResult.result,
        createdAt,
      });
    } catch (err) {
      // The person is told the file wasn't saved, so it mustn't stay behind
      // unrecorded, where nothing would ever tell the agent about it.
      log.error("uploads: couldn't record a placed file, removing it", { ...context, savedPath });
      await rm(savedPath, { force: true });
      throw err;
    }
    log.info("uploads: file saved", {
      ...context,
      uploadId,
      savedPath,
      sizeBytes,
      scan: scanResult.result,
    });
    return {
      status: "saved",
      uploadId,
      filename: savedName,
      savedPath,
      sizeBytes,
      scanResult: scanResult.result,
    };
  } finally {
    await rm(stagedPath, { force: true });
  }
}

type StagedScan =
  | { result: typeof UPLOAD_SCAN_RESULT.clean | typeof UPLOAD_SCAN_RESULT.unscanned }
  | {
      result: typeof UPLOAD_SCAN_RESULT.infected | typeof UPLOAD_SCAN_RESULT.error;
      detail: string;
    };

async function scanStaged(
  stagedPath: string,
  scanner: ScannerSpec | undefined,
): Promise<StagedScan> {
  if (scanner === undefined) return { result: UPLOAD_SCAN_RESULT.unscanned };
  return scanFile(stagedPath, scanner);
}

/**
 * Create `<data>/uploads/staging` and `<data>/uploads/quarantine` (mode 0700),
 * empty staging of anything a crash left behind, and prune quarantine past
 * its retention. Called once at daemon startup when uploads are on.
 */
export async function prepareUploadDirs(
  dataDir: string,
  now: Date = new Date(),
): Promise<{
  staging: string;
  quarantine: string;
}> {
  const root = join(dataDir, UPLOAD_LIMITS.SUBDIR);
  const staging = join(root, UPLOAD_LIMITS.STAGING_SUBDIR);
  const quarantine = join(root, UPLOAD_LIMITS.QUARANTINE_SUBDIR);

  for (const dir of [root, staging, quarantine]) {
    await mkdir(dir, { recursive: true, mode: UPLOAD_LIMITS.DIR_MODE });
    await chmod(dir, UPLOAD_LIMITS.DIR_MODE);
  }

  const leftovers = await readdir(staging);
  if (leftovers.length > 0) {
    log.warn("uploads: emptying staging of files left by an earlier run", {
      count: leftovers.length,
    });
    for (const name of leftovers) {
      await unlink(join(staging, name));
    }
  }

  const pruned = await pruneFilesOlderThan(quarantine, {
    retentionHours: UPLOAD_LIMITS.QUARANTINE_RETENTION_DAYS * HOURS_PER_DAY,
    dryRun: false,
    now: now.toISOString(),
    label: "upload quarantine",
  });
  if (pruned.removed > 0) {
    log.info("uploads: pruned old quarantined files", {
      removed: pruned.removed,
      olderThanDays: UPLOAD_LIMITS.QUARANTINE_RETENTION_DAYS,
    });
  }

  return { staging, quarantine };
}
