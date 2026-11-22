/**
 * Handler runbook types.
 *
 * A runbook is an operator-authored markdown file that instructs the
 * agent how to handle events of a given type. The file lives on disk
 * in the handlers directory and is read fresh at dispatch time.
 */

// ── Frontmatter fields ──────────────────────────────────────────

/**
 * Parsed YAML frontmatter from a handler runbook file.
 * All fields are optional — operators can write a bare markdown
 * file with no frontmatter and everything falls back to defaults.
 */
export interface HandlerFrontmatter {
  /** Explicit list of event types this handler covers. */
  event_types?: string[];
  /** Per-handler tool restriction (Layer 3 of enablement model). */
  allowed_tools?: string[];
  /** Which model alias to use for this handler's dispatch. */
  model_alias?: string;
  /** Skip events whose severity is below this level. */
  severity_threshold?: string;
  /** Default principal for escalations. */
  escalate_to?: string;
}

// ── Loaded runbook ──────────────────────────────────────────────

/**
 * A fully loaded and parsed handler runbook, ready for use
 * in building a Flow C request.
 */
export interface LoadedRunbook {
  /** Absolute path to the runbook file on disk. */
  path: string;
  /** Parsed frontmatter fields. */
  frontmatter: HandlerFrontmatter;
  /** The markdown body (everything after the frontmatter). */
  body: string;
}

// ── Resolution result ───────────────────────────────────────────

/** How the runbook was resolved from the event type. */
export const RESOLUTION_KINDS = ["exact", "prefix", "default", "none"] as const;
export type ResolutionKind = (typeof RESOLUTION_KINDS)[number];

/**
 * Result of resolving an event type to a handler runbook.
 * `kind` tells the caller how the match was found.
 */
export interface RunbookResolution {
  kind: ResolutionKind;
  /** The loaded runbook, or null if kind is "none". */
  runbook: LoadedRunbook | null;
}
