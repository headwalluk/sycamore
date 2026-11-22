/**
 * Split a file into its `---`-fenced frontmatter lines and its body.
 *
 * Pure and import-free so doctor can measure a TOC body exactly as the
 * request builders do; doctor can't reach the logger
 * (`tests/doctor-imports.test.ts`). `frontmatter.ts` wraps this and logs an
 * unclosed fence.
 */

export const FRONTMATTER_FENCE = "---";

/** UTF-8 byte-order mark; some editors prepend it and it would break the fence check. */
const BYTE_ORDER_MARK = 0xfeff;

export interface FrontmatterSplit {
  /** The lines between the fences. Empty when there's no frontmatter. */
  lines: string[];
  /** The content after the frontmatter, trimmed. The whole file when there's no frontmatter. */
  body: string;
  /** A fence opened on the first line and never closed; the whole file is body. */
  isFenceUnclosed: boolean;
}

/**
 * The frontmatter is fenced by `---` on the very first line and a matching
 * `---` later; with no leading fence the whole thing is body.
 */
export function splitFrontmatter(raw: string): FrontmatterSplit {
  const normalised = raw.charCodeAt(0) === BYTE_ORDER_MARK ? raw.slice(1) : raw;
  const lines = normalised.split(/\r?\n/);
  if (lines[0]?.trim() !== FRONTMATTER_FENCE) {
    return { lines: [], body: normalised.trim(), isFenceUnclosed: false };
  }

  const closingIndex = lines.findIndex(
    (line, index) => index > 0 && line.trim() === FRONTMATTER_FENCE,
  );
  if (closingIndex === -1) {
    return { lines: [], body: normalised.trim(), isFenceUnclosed: true };
  }

  return {
    lines: lines.slice(1, closingIndex),
    body: lines
      .slice(closingIndex + 1)
      .join("\n")
      .trim(),
    isFenceUnclosed: false,
  };
}
