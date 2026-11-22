/**
 * Spot a SOUL.md the operator hasn't finished: still the stock template,
 * or still holding one of its "Edit this section" placeholders. Left in,
 * the template's example host and rules reach the model as if they were
 * true.
 *
 * Pure text functions with no imports, so both `sycamore doctor` (which
 * must not load config or the logger) and the daemon's startup can use
 * them.
 */

/**
 * Phrases from templates/SOUL.md that mark a section the operator is meant
 * to fill in. Lower case; matched case-insensitively.
 */
export const SOUL_PLACEHOLDER_MARKERS: readonly string[] = [
  "edit this section",
  "replace with your actual",
];

const MARKDOWN_HEADING = /^#{1,6}\s+(.+?)\s*$/;

/** A SOUL.md line still holding a template placeholder. */
export interface SoulPlaceholder {
  line: number;
  /** The nearest heading above it, or null before the first heading. */
  section: string | null;
}

export function findSoulPlaceholders(text: string): SoulPlaceholder[] {
  const found: SoulPlaceholder[] = [];
  let section: string | null = null;
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const heading = MARKDOWN_HEADING.exec(line);
    if (heading) {
      section = heading[1] ?? null;
      continue;
    }
    const lowered = line.toLowerCase();
    const hasMarker = SOUL_PLACEHOLDER_MARKERS.some((marker) => lowered.includes(marker));
    if (hasMarker) found.push({ line: index + 1, section });
  }
  return found;
}

/** True when the soul is the template unchanged, ignoring surrounding whitespace. */
export function isStockSoul(soulText: string, templateText: string): boolean {
  return soulText.trim() === templateText.trim();
}

/**
 * One line saying what's unfinished about a soul, or null when nothing is.
 * The daemon logs it at startup; doctor gives the detail line by line.
 */
export function describeUnfinishedSoul(soulText: string, templateText: string): string | null {
  if (isStockSoul(soulText, templateText)) return "it's still the stock template";

  const placeholders = findSoulPlaceholders(soulText);
  if (placeholders.length === 0) return null;

  const lineNumbers = placeholders.map((placeholder) => placeholder.line).join(", ");
  return `it still has template placeholders on lines ${lineNumbers}`;
}
