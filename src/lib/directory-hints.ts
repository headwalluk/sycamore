/**
 * Directory-hint system block.
 *
 * Tells the agent where new files conventionally go on this host —
 * `~/Projects/`, `~/Documents/`, `~/Pictures/`, etc. — so when the
 * operator says "draft a letter and email it to me" the agent picks
 * a sensible default location instead of deciding ad-hoc. The block
 * is framed as a hint, not a rule: the operator's instructions and
 * any explicit path always override it.
 *
 * A second section tells the agent which Sycamore it is (version, and
 * whether it runs from the npm package or a source checkout), where its
 * bundled docs are, and points at `~/.sycamore/` for self-diagnosis. Without
 * the version line an agent asked "what version are you?" guesses, e.g. with
 * `git describe` in a checkout whose tags stopped at v0.14.0. The
 * agent can read `sycamore.toml` to answer questions like "why isn't
 * the OpenAI provider configured?" but should treat it as
 * operator-owned: don't write under `~/.sycamore/` in normal use.
 * Its secrets reach the agent redacted (`src/lib/secret-redactor.ts`).
 *
 * Resolved (absolute) paths only — the block is read by the model,
 * not the operator, and the model shouldn't have to expand tildes.
 * Operator overrides flow through `resolveDirectories` and
 * `[tasks].workspace_root`, so the rendered paths reflect the
 * operator's actual setup.
 *
 * Mirrors the helpers-block plumbing pattern: each flow's request
 * builder accepts an optional `directoryHints` input and pushes the
 * rendered block into `system[]` alongside the helpers blocks.
 */

import type { SystemBlock } from "../providers/types.js";

export interface DirectoryHintInputs {
  /** Default workspace root for new task directories (`~/Projects/` by default). */
  projects: string;
  /** Where standalone documents live (`~/Documents/`). */
  documents: string;
  /** Where image files live (`~/Pictures/`). */
  pictures: string;
  /** Transient downloads (`~/Downloads/`). */
  downloads: string;
  /** Audio (`~/Music/`). */
  music: string;
  /** Video (`~/Videos/`). */
  videos: string;
  /** Sycamore's own state root (`~/.sycamore/`). */
  sycamore: string;
  /** Sycamore's bundled documentation (`~/.local/share/sycamore/docs`). */
  docs: string;
  /** The running Sycamore version, from `package.json`. */
  sycamoreVersion: string;
  /**
   * The source checkout Sycamore is running from, or undefined when it runs
   * from the installed npm package.
   */
  sourceCheckout?: string;
}

/** One line saying which Sycamore this is and how it was installed. */
function describeInstall(inputs: DirectoryHintInputs): string {
  const isFromCheckout = inputs.sourceCheckout !== undefined;
  const source = isFromCheckout
    ? `from a source checkout at ${inputs.sourceCheckout}`
    : "installed from the npm package";
  return `You are running Sycamore v${inputs.sycamoreVersion}, ${source}.`;
}

/**
 * Render the directory-hint system block.
 *
 * Returns a single `SystemBlock` ready to push onto a builder's
 * `system[]` array. Cached as `ephemeral` so it slots into the
 * prompt-cache window alongside the helpers blocks.
 */
export function renderDirectoryHintsBlock(inputs: DirectoryHintInputs): SystemBlock {
  // Normalise every path to "no trailing slash" so the formatted
  // table aligns regardless of how the operator wrote the value.
  const trim = (p: string): string => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);

  const rows: Array<[string, string]> = [
    [trim(inputs.projects), "Multi-file work — code, drafts, anything spanning several files."],
    [trim(inputs.documents), "Standalone documents — letters, notes, exported PDFs."],
    [trim(inputs.pictures), "Image files."],
    [trim(inputs.downloads), "Transient downloads. Treat as temporary; clean up after use."],
    [trim(inputs.music), "Audio files."],
    [trim(inputs.videos), "Video files."],
  ];

  const widest = Math.max(...rows.map(([path]) => path.length));
  const formatted = rows.map(([path, desc]) => `  ${path.padEnd(widest)}   ${desc}`);

  const sycamoreDir = trim(inputs.sycamore);

  const text = [
    "## Conventional locations on this host",
    "",
    "Use these as defaults when the operator hasn't specified a location.",
    "The operator's instructions and any explicit path override these.",
    "",
    ...formatted,
    "",
    "## Sycamore's own state",
    "",
    describeInstall(inputs),
    `Sycamore's documentation is in ${trim(inputs.docs)}/.`,
    "",
    `Configuration and runtime state for this agent live under ${sycamoreDir}/. You can read ${sycamoreDir}/sycamore.toml when diagnosing config problems (gateway settings, model aliases, which providers are set up). Sycamore replaces its API keys and passwords with "[redacted secret: <name>]" in what tools return; leave the placeholders as they are and don't try to recover the values. Don't write under ${sycamoreDir}/ in normal operation; treat it as operator-owned config.`,
  ].join("\n");

  return { text, cacheControl: "ephemeral" };
}

/**
 * Append the directory-hint block to a flow's `system[]` array.
 * No-op when `inputs` is undefined — keeps tests that don't set up
 * directories from having to construct the full bundle.
 */
export function appendDirectoryHintsBlock(
  system: SystemBlock[],
  inputs: DirectoryHintInputs | undefined,
): void {
  if (!inputs) return;
  system.push(renderDirectoryHintsBlock(inputs));
}
