/**
 * Helper metadata parser (M31.1).
 *
 * Parses a raw `README.md` / `SKILL.md` file into a validated
 * `Helper`. Frontmatter is YAML via `src/lib/yaml-frontmatter.ts` (as
 * `src/handlers/runbook-loader.ts` uses); required fields
 * are coerced and validated; unknown fields are ignored silently.
 *
 * Rules:
 *   - `description` is the only required field. Missing → failure.
 *   - `name` defaults to the directory slug when absent.
 *   - `version` defaults to `"0.0.0"` when absent.
 *   - Type mismatches on any field (e.g. `description: 42`) fail
 *     rather than silently coerce; garbage-in / garbage-out is
 *     worse than skip-and-log.
 *
 * Returns a `ParseResult` discriminated union — never throws on
 * malformed input. The scanner handles failure surfacing.
 */

import { join } from "node:path";
import { parseYamlFrontmatter, type YamlFrontmatter } from "../lib/yaml-frontmatter.js";
import type { Helper, HelperFrontmatter, HelperMetadataFile, ParseResult } from "./types.js";

const DEFAULT_VERSION = "0.0.0";

/**
 * Frontmatter keys the parser knows about. Anything outside this set
 * passes through harmlessly but is collected as "unknown" so the
 * scanner can aggregate across the corpus.
 */
const KNOWN_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  "description",
  "name",
  "inputs",
  "outputs",
  "secrets",
  "version",
]);

/**
 * Parse a raw metadata file's contents. `slug` is the directory
 * name; `dirPath` is its absolute path; `metadataFile` is whichever
 * of README.md / SKILL.md the scanner decided to try.
 */
export function parseHelperMetadata(args: {
  slug: string;
  dirPath: string;
  metadataFile: HelperMetadataFile;
  raw: string;
}): ParseResult {
  const { slug, dirPath, metadataFile, raw } = args;

  let parsed: YamlFrontmatter;
  try {
    parsed = parseYamlFrontmatter(raw);
  } catch (err: unknown) {
    return {
      kind: "failure",
      reason: "yaml-parse-error",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const data = parsed.data;

  // description — required, must be a non-empty string.
  if (typeof data.description !== "string" || data.description.trim().length === 0) {
    return {
      kind: "failure",
      reason: "missing-required-fields",
      detail: "`description` is required and must be a non-empty string",
    };
  }

  const frontmatter: HelperFrontmatter = {
    description: data.description.trim(),
  };

  // name — optional, string.
  if (data.name !== undefined) {
    if (typeof data.name !== "string") {
      return {
        kind: "failure",
        reason: "invalid-field-types",
        detail: "`name` must be a string",
      };
    }
    frontmatter.name = data.name.trim();
  }

  // inputs — optional, string.
  if (data.inputs !== undefined) {
    if (typeof data.inputs !== "string") {
      return {
        kind: "failure",
        reason: "invalid-field-types",
        detail: "`inputs` must be a string",
      };
    }
    frontmatter.inputs = data.inputs;
  }

  // outputs — optional, string.
  if (data.outputs !== undefined) {
    if (typeof data.outputs !== "string") {
      return {
        kind: "failure",
        reason: "invalid-field-types",
        detail: "`outputs` must be a string",
      };
    }
    frontmatter.outputs = data.outputs;
  }

  // secrets — optional, array of strings.
  if (data.secrets !== undefined) {
    if (!Array.isArray(data.secrets) || !data.secrets.every((v) => typeof v === "string")) {
      return {
        kind: "failure",
        reason: "invalid-field-types",
        detail: "`secrets` must be an array of strings",
      };
    }
    frontmatter.secrets = data.secrets as string[];
  }

  // version — optional, string.
  if (data.version !== undefined) {
    if (typeof data.version !== "string") {
      return {
        kind: "failure",
        reason: "invalid-field-types",
        detail: "`version` must be a string",
      };
    }
    frontmatter.version = data.version;
  }

  const helper: Helper = {
    slug,
    dirPath,
    metadataFile,
    metadataPath: join(dirPath, metadataFile),
    description: frontmatter.description,
    name: frontmatter.name ?? slug,
    inputs: frontmatter.inputs,
    outputs: frontmatter.outputs,
    secrets: frontmatter.secrets,
    version: frontmatter.version ?? DEFAULT_VERSION,
    bodyMarkdown: parsed.content.trim(),
  };

  // Collect any frontmatter keys we didn't recognise. The scanner
  // aggregates these across every helper so operators see one
  // end-of-scan log line naming all the extra metadata their corpus
  // carries — useful when adopting community skill repos that use
  // richer schemas (intent, type, theme, best_for, scenarios,
  // estimated_time, etc.).
  const unknownFields = Object.keys(data).filter((k) => !KNOWN_FRONTMATTER_KEYS.has(k));

  return { kind: "success", helper, unknownFields };
}
