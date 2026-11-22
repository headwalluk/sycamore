/**
 * Flat frontmatter for catalog entries and TOC files.
 *
 * Frontmatter here is a block of `key: value` lines fenced by `---`, written
 * by the agent, the operator or a housekeeping pass. It's parsed line by line
 * rather than as strict YAML: everything after the first colon is the value,
 * so a summary like `agent documentation: installation, config` is ordinary
 * prose, not a nested mapping to reject. Parsing never throws. A file with an
 * opened but unclosed fence is logged and treated as body-only, so a bad file
 * degrades to "no metadata" rather than breaking prompt assembly.
 *
 * Moved here from `src/lib/context-toc.ts` (M45) when the catalog layer (M49)
 * needed the same parser.
 */

import { log } from "../lib/log.js";
import { FRONTMATTER_FENCE, splitFrontmatter } from "./frontmatter-split.js";

export interface ParsedFrontmatter {
  /** Every `key: value` pair found, values trimmed and unquoted. Empty values are dropped. */
  fields: Record<string, string>;
  /** The content after the frontmatter, trimmed. The whole file when there's no frontmatter. */
  body: string;
}

/** Strip one layer of matching single or double quotes wrapping a value. */
function stripWrappingQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  const isQuoted = (first === '"' || first === "'") && last === first;
  return isQuoted ? value.slice(1, -1) : value;
}

/**
 * Parse a file's frontmatter into flat fields and return the body without it.
 * Blank lines, `#` comments and lines with no colon are ignored.
 */
export function parseFrontmatter(raw: string, sourcePath: string): ParsedFrontmatter {
  const { lines, body, isFenceUnclosed } = splitFrontmatter(raw);
  if (isFenceUnclosed) {
    log.warn("frontmatter: fence opened but never closed, treating the file as body-only", {
      sourcePath,
    });
  }

  const fields: Record<string, string> = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const colonIndex = trimmed.indexOf(":");
    if (colonIndex === -1) continue;

    const key = trimmed.slice(0, colonIndex).trim();
    const value = stripWrappingQuotes(trimmed.slice(colonIndex + 1).trim());
    if (key === "" || value === "") continue;
    fields[key] = value;
  }

  return { fields, body };
}

/**
 * Render fields and a body back into a file. Keys are written in the order
 * given; values must be single-line, since the parser reads one line per key.
 */
export function renderFrontmatter(fields: Record<string, string>, body: string): string {
  const lines: string[] = [FRONTMATTER_FENCE];
  for (const [key, value] of Object.entries(fields)) {
    const singleLine = value.replace(/\s*\r?\n\s*/g, " ").trim();
    if (singleLine === "") continue;
    lines.push(`${key}: ${singleLine}`);
  }
  lines.push(FRONTMATTER_FENCE, "", body.trim(), "");
  return lines.join("\n");
}
