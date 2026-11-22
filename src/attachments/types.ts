/**
 * The file types an agent may attach to a chat reply (M59), and the MIME type
 * each one is sent as.
 *
 * Extensions only, from a small allowlist we refine as we go. The MIME type
 * the client is told always comes from this table, never from the file, so
 * it's fixed and predictable. Scripts, executables, HTML and SVG (which can
 * carry script) are left out on purpose. `[attachments] extensions` picks from
 * this table, and an extension that isn't here can't be configured.
 *
 * No imports, so the config parser can use it.
 */

export const ATTACHMENT_MIME_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  csv: "text/csv",
  md: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  pdf: "application/pdf",
  zip: "application/zip",
};

/** Whether `extension` (lower case, no dot) is in the table. */
export function isKnownAttachmentExtension(extension: string): boolean {
  return Object.hasOwn(ATTACHMENT_MIME_TYPES, extension);
}

/** The MIME type for an extension in the table. Throws for one that isn't. */
export function attachmentMimeType(extension: string): string {
  const mime = ATTACHMENT_MIME_TYPES[extension];
  if (mime === undefined) {
    throw new Error(`no MIME type for attachment extension "${extension}"`);
  }
  return mime;
}
