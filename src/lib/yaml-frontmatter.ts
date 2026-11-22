/**
 * YAML frontmatter for helper READMEs and handler runbooks.
 *
 * A file may open with a `---` line, a block of YAML, and a closing `---`
 * line; everything after that is the body. Unlike the flat catalog parser
 * (`src/catalog/frontmatter.ts`), this is real YAML: helper `inputs` and
 * `outputs` are nested structures.
 *
 * Replaces `gray-matter`, whose bundled `js-yaml` 3 carried open advisories.
 * The YAML goes through `js-yaml` 5, which follows the YAML 1.2 core schema:
 * the one visible difference from gray-matter is that a date such as
 * `2026-10-11` stays a string instead of becoming a `Date`. js-yaml 5 also
 * refuses an empty document, so blank or comment-only frontmatter is
 * recognised here first and treated as no data.
 *
 * Throws on malformed input (bad YAML, an unclosed fence, frontmatter that
 * isn't a mapping). Callers decide whether that is a skip-and-log or a
 * failure.
 */

import { load } from "js-yaml";

const FRONTMATTER_FENCE = "---";

/** UTF-8 byte-order mark; some editors prepend it and it would break the fence check. */
const BYTE_ORDER_MARK = 0xfeff;

export interface YamlFrontmatter {
  /** The parsed frontmatter mapping. Empty when the file has none. */
  data: Record<string, unknown>;
  /** Everything after the closing fence, untrimmed. The whole file when there's no frontmatter. */
  content: string;
}

function isFenceLine(line: string): boolean {
  return line.replace(/\r$/, "").trimEnd() === FRONTMATTER_FENCE;
}

function isBlankYaml(yamlText: string): boolean {
  return yamlText.split("\n").every((line) => {
    const trimmed = line.trim();
    return trimmed.length === 0 || trimmed.startsWith("#");
  });
}

function isPlainMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseYamlFrontmatter(raw: string): YamlFrontmatter {
  const text = raw.charCodeAt(0) === BYTE_ORDER_MARK ? raw.slice(1) : raw;
  const lines = text.split("\n");

  const firstLine = lines[0] ?? "";
  if (!isFenceLine(firstLine)) {
    return { data: {}, content: text };
  }

  const closingIndex = lines.findIndex((line, index) => index > 0 && isFenceLine(line));
  if (closingIndex === -1) {
    throw new Error("frontmatter opens with `---` but has no closing `---` line");
  }

  const yamlText = lines.slice(1, closingIndex).join("\n");
  const content = lines.slice(closingIndex + 1).join("\n");

  if (isBlankYaml(yamlText)) {
    return { data: {}, content };
  }

  const loaded: unknown = load(yamlText);
  const isEmptyFrontmatter = loaded === undefined || loaded === null;
  if (isEmptyFrontmatter) {
    return { data: {}, content };
  }
  if (!isPlainMapping(loaded)) {
    const actual = Array.isArray(loaded) ? "a list" : typeof loaded;
    throw new Error(`frontmatter must be a YAML mapping, got ${actual}`);
  }
  return { data: loaded, content };
}
