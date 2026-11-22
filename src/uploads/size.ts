/**
 * File sizes for people (M55): "48 KB", "14.2 MB". Binary units with the
 * everyday labels, so the 10 MiB cap reads as "10 MB".
 */

const BYTES_PER_KB = 1024;
const BYTES_PER_MB = BYTES_PER_KB * 1024;
/** Below this many MB, show one decimal place. */
const WHOLE_MB_FROM = 100;

export function formatFileSize(bytes: number): string {
  if (bytes < BYTES_PER_KB) return `${bytes} bytes`;
  if (bytes < BYTES_PER_MB) return `${Math.max(1, Math.round(bytes / BYTES_PER_KB))} KB`;
  const megabytes = bytes / BYTES_PER_MB;
  const rounded =
    megabytes < WHOLE_MB_FROM ? Math.round(megabytes * 10) / 10 : Math.round(megabytes);
  return `${rounded} MB`;
}
