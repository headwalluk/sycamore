/**
 * Shared types for the helpers layer (M31).
 *
 * Helpers are operator-authored capabilities under `~/helpers/<slug>/`.
 * Each helper is a directory containing a `README.md` (preferred) or
 * `SKILL.md` (fallback, for cloned Claude Code skill repos) with YAML
 * frontmatter + a markdown body. See docs/helper-runbook.md.
 */

import type { HelperFormSummary } from "../forms/helper-forms.js";

/**
 * Raw frontmatter shape after YAML parse + type coercion. Only
 * `description` is required; everything else is optional.
 *
 * `name` is a human-readable display name. When absent, callers
 * default it to the directory slug. When present, it may differ from
 * the slug — a `name` collision across two helpers is a warning (not
 * an error), and the directory slug remains the primary identifier
 * the agent uses to refer to the helper.
 */
export interface HelperFrontmatter {
  description: string;
  name?: string;
  inputs?: string;
  outputs?: string;
  secrets?: string[];
  version?: string;
}

/**
 * Which of the two metadata-file conventions the scanner picked up.
 * README.md is preferred; SKILL.md is the fallback used by community
 * skill repos cloned into `~/helpers/` without renaming.
 */
export type HelperMetadataFile = "README.md" | "SKILL.md";

/**
 * A resolved helper — frontmatter parsed, defaults applied, body
 * captured.
 *
 * Callers treat `slug` as the primary identifier (unique by
 * filesystem) and `name` as a display label (optional, may collide
 * with other helpers' names).
 */
export interface Helper {
  /** Directory name. Primary identifier; unique by filesystem. */
  slug: string;
  /** Absolute path to the helper's directory. */
  dirPath: string;
  /** Which metadata file the scanner parsed for this helper. */
  metadataFile: HelperMetadataFile;
  /** Absolute path to the parsed metadata file (`<dirPath>/<metadataFile>`). */
  metadataPath: string;

  /** Required. One-line summary, surfaced in the system prompt. */
  description: string;
  /** Optional display name. Defaults to `slug` when frontmatter omits it. */
  name: string;
  /** Optional free-form hint at args/stdin. */
  inputs?: string;
  /** Optional free-form hint at return shape. */
  outputs?: string;
  /** Optional list of env-var names the helper expects. */
  secrets?: string[];
  /** Optional semver-ish. Defaults to "0.0.0" when frontmatter omits it. */
  version: string;
  /** Markdown body (post-frontmatter content), agent reads via `file_read` when it needs detail. */
  bodyMarkdown: string;
  /** Valid forms in `forms/*.json`, read fresh on each scan (never cached with the metadata). */
  forms?: HelperFormSummary[];
}

/**
 * Why a parse attempt produced no usable helper. Surfaced by the
 * scanner at debug level — operators set `[log] level = "debug"`
 * to diagnose silent skips.
 */
export type ParseFailureReason =
  "file-missing" | "yaml-parse-error" | "missing-required-fields" | "invalid-field-types";

export type ParseResult =
  | {
      kind: "success";
      helper: Helper;
      /**
       * Frontmatter keys that the parser saw but didn't recognise.
       * These pass through harmlessly (the YAML parser reads them; we
       * ignore them) but the scanner aggregates them across all
       * helpers and emits a single end-of-scan info line so operators
       * can see what extra metadata their corpus carries — useful when
       * adopting community skill repos that use richer schemas.
       */
      unknownFields: string[];
    }
  | { kind: "failure"; reason: ParseFailureReason; detail?: string };

/**
 * Information about a directory that was skipped during a scan.
 * Surfaced in the startup banner ("skipped: N") so operators see
 * the count without trawling logs.
 */
export interface SkippedHelper {
  slug: string;
  reason: ParseFailureReason | "no-metadata-file";
  detail?: string;
}

/**
 * Aggregate result of a `scanHelpers` pass.
 *
 * Per-request callers (the request-builders' `appendHelperBlocks`)
 * use only `helpers`. The startup scan in `src/app.ts` uses all
 * three fields to populate the banner and emit the one-time
 * "additional helper meta fields" log.
 */
export interface ScanResult {
  /** Helpers that parsed cleanly with required fields, sorted by slug. */
  helpers: Helper[];
  /** Subdirectories that didn't yield a usable helper. */
  skipped: SkippedHelper[];
  /**
   * Union of frontmatter keys observed across all helpers that the
   * parser doesn't currently recognise. Sorted for deterministic
   * output. Passed-through harmlessly per helper; aggregated here so
   * the scanner caller can log them once at the end of the scan
   * rather than per-helper-per-request (which would spam logs).
   */
  unknownFields: string[];
  /**
   * Wall-clock duration of the scan in milliseconds, measured via
   * `performance.now()`. The startup scan reports this in the banner
   * — direct evidence for M31.2's "is the mtime cache worth adding?"
   * question. Per-request scans don't surface it (would be log noise
   * per turn), but operators can still reach it via the return value
   * if they want to instrument something.
   */
  durationMs: number;
}
