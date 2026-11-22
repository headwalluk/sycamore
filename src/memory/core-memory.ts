/**
 * The structure of `core.md` (M49 phase 3).
 *
 * Core is a set of `## Section`s, loaded whole into every request. Two
 * conventions make it maintainable one section at a time:
 *
 *   - **`## Unfiled`** is where the nightly dream adds new core facts. The
 *     agent still sees them; housekeeping later files each into its section,
 *     moves it down to long-term memory, or drops it. Before this, the dream
 *     appended to the end of the file, so every new fact landed under whatever
 *     section happened to be last (216 bullets under "Paul's websites" on Zee).
 *   - **`<!-- keep -->`** on a heading line marks a section the operator wants
 *     in core permanently. Housekeeping never moves it out, however far over
 *     budget core is.
 *
 * Pure functions only: parse, render, append, refile. The maintenance steps
 * live in `core-housekeeping-executor.ts`.
 */

export const UNFILED_HEADING = "Unfiled";
export const KEEP_MARKER = "<!-- keep -->";

const SECTION_HEADING_PATTERN = /^##\s+(.+?)\s*$/;
const UNFILED_HEADING_PATTERN = /^##\s+unfiled\b/i;

export interface CoreSection {
  /** Heading text, without `## ` or the keep marker. */
  heading: string;
  /** Marked `<!-- keep -->`: never demoted. */
  keep: boolean;
  /** Everything under the heading, trimmed. */
  body: string;
}

export interface CoreDocument {
  /** The H1 and any text before the first `##` section, trimmed. */
  preamble: string;
  /** The ordinary sections, in file order (`## Unfiled` excluded). */
  sections: CoreSection[];
  /** The bullets under `## Unfiled`, each possibly several lines. */
  unfiled: string[];
}

/**
 * Split text into bullets: a line starting `- ` starts one, and following
 * non-blank lines (wrapped text, nested bullets) belong to it. Text before the
 * first bullet counts as a bullet of its own, so nothing is lost.
 */
export function splitBullets(text: string): string[] {
  const bullets: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    const joined = current.join("\n").trim();
    if (joined.length > 0) bullets.push(joined);
    current = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("- ")) {
      flush();
      current.push(line);
    } else if (line.trim().length === 0) {
      flush();
    } else {
      current.push(line);
    }
  }
  flush();
  return bullets;
}

/** Parse `core.md` into its preamble, sections and unfiled bullets. */
export function parseCore(content: string): CoreDocument {
  const preamble: string[] = [];
  const sections: { heading: string; keep: boolean; lines: string[]; unfiled: boolean }[] = [];

  for (const line of content.split(/\r?\n/)) {
    const match = line.match(SECTION_HEADING_PATTERN);
    if (match) {
      const raw = match[1];
      sections.push({
        heading: raw.replace(KEEP_MARKER, "").trim(),
        keep: raw.includes(KEEP_MARKER),
        lines: [],
        unfiled: UNFILED_HEADING_PATTERN.test(line),
      });
      continue;
    }
    const current = sections.at(-1);
    if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }

  const unfiled: string[] = [];
  const ordinary: CoreSection[] = [];
  for (const section of sections) {
    const body = section.lines.join("\n").trim();
    if (section.unfiled) {
      unfiled.push(...splitBullets(body));
    } else {
      ordinary.push({ heading: section.heading, keep: section.keep, body });
    }
  }
  return { preamble: preamble.join("\n").trim(), sections: ordinary, unfiled };
}

/** Render a parsed core back to markdown, `## Unfiled` last when it has bullets. */
export function renderCore(doc: CoreDocument): string {
  const parts: string[] = [];
  if (doc.preamble.length > 0) parts.push(doc.preamble);
  for (const section of doc.sections) {
    const heading = `## ${section.heading}${section.keep ? ` ${KEEP_MARKER}` : ""}`;
    parts.push(section.body.length > 0 ? `${heading}\n\n${section.body}` : heading);
  }
  if (doc.unfiled.length > 0) {
    parts.push(`## ${UNFILED_HEADING}\n\n${doc.unfiled.join("\n")}`);
  }
  return `${parts.join("\n\n")}\n`;
}

/**
 * Add new facts under `## Unfiled`. When that section is already the last one,
 * the bullets are appended to the end of the file and nothing else is touched;
 * otherwise the file is parsed and re-rendered with them in place.
 */
export function appendUnfiled(content: string, bullets: string[]): string {
  if (bullets.length === 0) return content;
  const additions = bullets.join("\n");
  const headings = content.split(/\r?\n/).filter((line) => SECTION_HEADING_PATTERN.test(line));
  const lastHeading = headings.at(-1);

  if (lastHeading !== undefined && UNFILED_HEADING_PATTERN.test(lastHeading)) {
    return `${content.trimEnd()}\n${additions}\n`;
  }
  if (!headings.some((line) => UNFILED_HEADING_PATTERN.test(line))) {
    return `${content.trimEnd()}\n\n## ${UNFILED_HEADING}\n\n${additions}\n`;
  }
  const doc = parseCore(content);
  doc.unfiled.push(...bullets);
  return renderCore(doc);
}

/**
 * Move every bullet of the named section into `## Unfiled` and remove the
 * section, so housekeeping re-files them. The one-off repair for facts the old
 * dream appended under the wrong heading. Throws if there's no such section or
 * it's marked keep.
 */
export function refileSection(content: string, heading: string): string {
  const doc = parseCore(content);
  const wanted = heading.trim().toLowerCase();
  const index = doc.sections.findIndex((s) => s.heading.toLowerCase() === wanted);
  if (index === -1) {
    const names = doc.sections.map((s) => `"${s.heading}"`).join(", ");
    throw new Error(`core.md has no section "${heading}". Sections: ${names}`);
  }
  const section = doc.sections[index];
  if (section.keep) {
    throw new Error(
      `"${section.heading}" is marked ${KEEP_MARKER}; remove the marker to refile it`,
    );
  }
  doc.sections.splice(index, 1);
  doc.unfiled.unshift(...splitBullets(section.body));
  return renderCore(doc);
}
