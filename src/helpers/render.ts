/**
 * Helper system-block renderers (M31.1).
 *
 * Produces two system blocks that get appended to every LLM request
 * by the flow request-builders:
 *
 *   1. **Helper authoring guide** — static, always injected regardless
 *      of whether any helpers exist on disk. Teaches the agent the
 *      file-system shape, frontmatter schema, and authoring flow so
 *      "create a helper that…" is part of its baseline repertoire.
 *      Points at `docs/helpers.md` as the master reference.
 *
 *   2. **Available helpers** — per-request, scanned fresh from
 *      `~/helpers/`, omitted entirely when zero helpers resolve. One
 *      stanza per helper: slug + description, plus a metadata line
 *      carrying the inputs/outputs hints and — load-bearingly — the
 *      env-var secrets the helper expects. Surfacing the secrets here
 *      (rather than burying them in the README body the agent might
 *      skip) is what lets the agent realise up front that a helper
 *      needs `shell_exec`'s `secrets` injection. The full README body
 *      is still readable via `file_read` for the exact invocation.
 */

import type { SystemBlock } from "../providers/types.js";
import type { Helper } from "./types.js";

// ── Authoring guide ──────────────────────────────────────────────

/**
 * Static system block teaching the agent how helpers work. Copy is
 * Sycamore-controlled (operators shouldn't edit it), so living as a
 * const string in the source is both simpler than a runtime-loaded
 * markdown asset and one fewer failure mode.
 *
 * Kept short (~20 lines rendered). The "Building helpers and other
 * code" part steers the agent towards a coding agent (a helper such as
 * `coding`) for anything beyond a small script, and keeps new work in
 * a work folder until the operator approves it. The helper standard
 * lives in the bundled `helper-runbook.md`, readable via `file_read`.
 */
const HELPER_AUTHORING_GUIDE = `## Authoring helpers

The operator can extend your capabilities with "helpers" — operator-authored scripts and procedures you can discover via the "Available helpers" block. Helpers live under \`~/helpers/<slug>/\`. Each helper is a directory containing:

- A \`README.md\` (preferred) or \`SKILL.md\` (fallback, for Claude Code skill compatibility) with YAML frontmatter. Only \`description\` is required.
- Optionally, one or more executables you invoke via \`shell_exec\`. A helper with no executable is valid — the README itself is the capability, and you follow the documented procedure using stock tools.

When invoking a script bundled inside a helper, set \`shell_exec\`'s \`helper\` field to the helper's slug. The tool resolves it to the helper's directory and runs the command from there, so commands write naturally as \`bash my-script.sh\` rather than hardcoding an absolute path. Helper READMEs that document their invocation should use the same shape — operators with custom \`[directories].helpers\` paths still work without ceremony.

### Building helpers and other code

You can write code with your operator: scripts, helpers, whole projects. For anything more than a short, read-only script for your own use, the preferred route is a proper coding agent. If a helper in your "Available helpers" list hands work to one (the \`coding\` helper, for example), use it: write a clear brief, let the coding agent build and test the work, then check it yourself before you report back. That helper's README says when a job is small enough to do yourself. If you have no such helper, tell your operator before you take on anything substantial, and keep what you write small and tested.

Build in a work folder such as \`~/work/<slug>/\`, never straight into \`~/helpers/\`. A new or changed helper goes into \`~/helpers/\` only once your operator has approved it.

The helper standard (README layout, secrets, exit codes, offline tests) is in the bundled docs at \`helper-runbook.md\`, readable via \`file_read\`.`;

/**
 * Return the static authoring-guide system block. Always present
 * regardless of whether any helpers exist — teaches the agent how
 * the capability works so authoring new ones is in-repertoire.
 */
export function renderAuthoringGuideBlock(): SystemBlock {
  return { text: HELPER_AUTHORING_GUIDE, cacheControl: "ephemeral" };
}

// ── Available helpers ────────────────────────────────────────────

/**
 * Build the optional indented metadata line for one helper. Returns
 * an empty string when the helper declares none of inputs/outputs/
 * secrets — in which case the caller emits just the primary line.
 *
 * Secrets are the load-bearing field: a helper's frontmatter
 * `secrets` lists the env-var names it expects, but injection is not
 * automatic — the agent must pass them through `shell_exec`'s
 * `secrets` map. Naming them here is what surfaces that requirement
 * before the first (failing) invocation.
 */
function renderHelperMetaLine(helper: Helper): string {
  const parts: string[] = [];
  if (helper.inputs) parts.push(`inputs: ${helper.inputs}`);
  if (helper.outputs) parts.push(`outputs: ${helper.outputs}`);
  if (helper.secrets && helper.secrets.length > 0) {
    parts.push(`secrets: ${helper.secrets.join(", ")}`);
  }
  if (helper.forms && helper.forms.length > 0) {
    const forms = helper.forms.map((form) =>
      form.params.length > 0 ? `${form.name} (params: ${form.params.join(", ")})` : form.name,
    );
    parts.push(`forms: ${forms.join(", ")}`);
  }
  if (parts.length === 0) return "";
  return `\n  ${parts.join(" · ")}`;
}

/**
 * Render the per-request "Available helpers" system block. Returns
 * null when `helpers` is empty — the caller omits the block
 * entirely rather than emitting an empty section.
 */
export function renderAvailableHelpersBlock(helpers: Helper[]): SystemBlock | null {
  if (helpers.length === 0) return null;

  const header = `## Available helpers

The operator has provided the following helpers. Read each helper's README for full usage details before the first invocation: \`file_read <dirPath>/<README.md|SKILL.md>\`. A helper's \`secrets\` are env-var names it expects — they are not injected automatically; supply them via \`shell_exec\`'s \`secrets\` map when you invoke it. A helper's \`forms\` are its setup forms: to collect that helper's credentials or settings, open one with \`form_open\` (\`helper\`, plus \`form\` and \`params\` when listed) rather than writing your own form or asking in chat; if you don't have \`form_open\`, the person can type \`/setup <helper>\` with the same params.`;

  const lines = helpers.map(
    (helper) => `- \`${helper.slug}\` — ${helper.description}${renderHelperMetaLine(helper)}`,
  );

  return {
    text: `${header}\n\n${lines.join("\n")}`,
    cacheControl: "ephemeral",
  };
}
