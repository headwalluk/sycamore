/**
 * `sycamore helpers` — inspect operator-authored helpers (M31.3).
 *
 * Helpers live under `~/helpers/<slug>/` as a `README.md` (or `SKILL.md`)
 * with YAML frontmatter, optionally alongside an executable the agent
 * invokes via `shell_exec`. Phase 1 (M31.1) discovers them and injects an
 * "Available helpers" system block; this CLI is the operator's window onto
 * that same discovery, plus a structural validator.
 *
 * Two subcommands:
 *   - `list` — prints exactly what the scanner sees: the valid helpers and,
 *     crucially, the directories it *skipped* with the reason. The point is
 *     debugging "why isn't my helper showing up?" without spending an LLM turn.
 *   - `validate <name>` — structural checks on one helper: it parses, carries
 *     a description, and (if it ships companion files) has something runnable.
 *     Never executes the helper — the agent is the runtime check.
 *
 * Reads the filesystem only; no DB, no daemon assumption.
 */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { FILE_PERMISSIONS } from "../../constants.js";
import { resolveDirectories } from "../../directories.js";
import { nonPortablePatternFields } from "../../forms/definition.js";
import { checkHelperForms, setupCommand } from "../../forms/helper-forms.js";
import { scanHelpers, tryResolveHelper, type ScanResult } from "../../helpers/index.js";
import { table, truncate } from "../format.js";
import { errnoCode, rethrowUnlessErrno } from "../../lib/expected-errors.js";

// ── Constants ─────────────────────────────────────────────────────

/** Description column is truncated so the table stays one helper per line. */
const DESCRIPTION_PREVIEW_MAX = 60;

/**
 * Filenames the scanner treats as metadata, not as runnable companions.
 * Excluded (along with any other `.md` doc) when hunting for an executable.
 */
const METADATA_FILENAMES: ReadonlySet<string> = new Set(["README.md", "SKILL.md"]);

/** Collapse internal whitespace (incl. newlines) so a value renders on one table row. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// ── list rendering ────────────────────────────────────────────────

/**
 * Render a scan result for `helpers list`: a table of valid helpers, then a
 * "Skipped" section naming each unparseable directory and why, then a trailing
 * note for any unrecognised frontmatter keys seen across the corpus.
 *
 * Pure (no I/O) so it can be unit-tested against synthetic `ScanResult`s.
 * Callers handle the fully-empty case before calling this.
 */
export function renderHelpersList(result: ScanResult): string {
  const sections: string[] = [];

  if (result.helpers.length > 0) {
    const rows = result.helpers.map((helper) => [
      helper.slug,
      helper.name,
      helper.version,
      helper.metadataFile,
      truncate(oneLine(helper.description), DESCRIPTION_PREVIEW_MAX),
    ]);
    sections.push(table(["Slug", "Name", "Version", "File", "Description"], rows));
  }

  if (result.skipped.length > 0) {
    const rows = result.skipped.map((skipped) => [
      skipped.slug,
      skipped.reason,
      skipped.detail ?? "",
    ]);
    sections.push(
      `Skipped (${result.skipped.length}):\n${table(["Slug", "Reason", "Detail"], rows)}`,
    );
  }

  if (result.unknownFields.length > 0) {
    sections.push(
      `Additional frontmatter keys seen across helpers: ${result.unknownFields.join(", ")}`,
    );
  }

  return sections.join("\n\n");
}

// ── validate ──────────────────────────────────────────────────────

/** One structural check and its outcome. `fail` is the only exit-code mover. */
export interface ValidationCheck {
  status: "pass" | "warn" | "fail";
  message: string;
}

export interface ValidationReport {
  checks: ValidationCheck[];
  /** True when no check failed (warnings are tolerated). */
  ok: boolean;
}

const STATUS_GLYPH: Record<ValidationCheck["status"], string> = {
  pass: "✓",
  warn: "⚠",
  fail: "✗",
};

/** Build a `ValidationReport` from a check list, deriving `ok`. */
export function buildValidationReport(checks: ValidationCheck[]): ValidationReport {
  return { checks, ok: checks.every((check) => check.status !== "fail") };
}

/** Render a report as one glyph-prefixed line per check, then a summary. */
export function renderValidationReport(slug: string, report: ValidationReport): string {
  const lines = report.checks.map((check) => `${STATUS_GLYPH[check.status]} ${check.message}`);
  const summary = report.ok
    ? `${slug}: all structural checks passed`
    : `${slug}: validation failed — see the ✗ lines above`;
  return [...lines, "", summary].join("\n");
}

/**
 * Structurally validate one helper directory. Resolves just this directory
 * through the scanner's own `tryResolveHelper` (so validate agrees exactly
 * with how the daemon would parse it, without re-scanning the whole corpus),
 * then adds the executable-bit check the scanner doesn't do.
 *
 * Hard failures (exit non-zero): directory missing/not-a-directory, or the
 * scanner can't parse it into a helper (bad YAML, no description, no metadata
 * file). Everything structural-but-survivable is a warning: a `name` that
 * diverges from the slug, a dot-prefixed directory the scanner ignores, an
 * unreadable companion, and companion files lacking the executable bit — the
 * schema declares no entrypoint, so we can't prove a missing `+x` is a defect
 * rather than a data asset or an interpreter-run script.
 */
export async function validateHelper(slug: string, helpersRoot: string): Promise<ValidationReport> {
  const dirPath = join(helpersRoot, slug);

  let isDir: boolean;
  try {
    isDir = (await stat(dirPath)).isDirectory();
  } catch (error) {
    rethrowUnlessErrno(error, "ENOENT", "ENOTDIR", "EACCES");
    return buildValidationReport([
      { status: "fail", message: `no helper directory at ${dirPath} (${errnoCode(error)})` },
    ]);
  }
  if (!isDir) {
    return buildValidationReport([{ status: "fail", message: `${dirPath} is not a directory` }]);
  }

  // Same per-directory resolution the scanner runs (README.md preferred,
  // SKILL.md fallback), so validate reports exactly what parsing this helper
  // would yield — but scoped to the one directory the operator named.
  const outcome = await tryResolveHelper(slug, dirPath);
  if (outcome.kind === "skipped") {
    const detail = outcome.skipped.detail ? `: ${outcome.skipped.detail}` : "";
    return buildValidationReport([
      {
        status: "fail",
        message: `the scanner can't parse this helper — ${outcome.skipped.reason}${detail}`,
      },
    ]);
  }

  const helper = outcome.helper;
  const checks: ValidationCheck[] = [
    { status: "pass", message: `${helper.metadataFile} parses with a description` },
  ];

  // The scanner skips dot-prefixed directories by name, so a helper that
  // parses fine here would still never reach the agent. Surface that.
  if (slug.startsWith(".")) {
    checks.push({
      status: "warn",
      message: "directory is dot-prefixed — the scanner ignores it, so the agent never sees it",
    });
  }

  // name is a display label and may legitimately differ from the slug, but a
  // divergence is worth surfacing — it's usually a typo, occasionally intent.
  if (helper.name !== slug) {
    checks.push({
      status: "warn",
      message: `declared name "${helper.name}" differs from directory slug "${slug}"`,
    });
  }

  checks.push(...(await checkExecutables(dirPath)));
  checks.push(...(await checkForms(slug, dirPath, helper.secrets)));
  return buildValidationReport(checks);
}

/**
 * Inspect a helper directory's runnable companions (everything that isn't a
 * dotfile, the metadata file, or another `.md` doc). A README-only
 * (skill-shape) helper is fine. Each companion with the executable bit passes;
 * each without it warns — the agent may run it via an interpreter
 * (`python3 foo.py`) or it may be a data asset, so a missing `+x` is a hint to
 * the operator, not a provable defect. An unreadable companion warns too,
 * rather than being silently dropped.
 */
async function checkExecutables(dirPath: string): Promise<ValidationCheck[]> {
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (err: unknown) {
    return [
      {
        status: "fail",
        message: `could not read directory: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }

  const companions = entries
    .filter(
      (name) =>
        !name.startsWith(".") &&
        !METADATA_FILENAMES.has(name) &&
        !name.toLowerCase().endsWith(".md"),
    )
    .sort();

  if (companions.length === 0) {
    return [
      { status: "pass", message: "no executable — skill-shape helper (README procedure only)" },
    ];
  }

  const inspected = await Promise.all(
    companions.map(async (name) => {
      try {
        return { name, st: await stat(join(dirPath, name)) };
      } catch (err: unknown) {
        return { name, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  const checks: ValidationCheck[] = [];
  for (const item of inspected) {
    if ("error" in item) {
      checks.push({ status: "warn", message: `could not stat ${item.name}: ${item.error}` });
      continue;
    }
    if (!item.st.isFile()) continue;
    const executable = (item.st.mode & FILE_PERMISSIONS.EXECUTABLE_MASK) !== 0;
    checks.push(
      executable
        ? { status: "pass", message: `executable: ${item.name} (+x)` }
        : {
            status: "warn",
            message: `not executable: ${item.name} (run \`chmod +x\` if the agent invokes it directly)`,
          },
    );
  }

  // Directory entries were all symlinks-to-dirs or sockets (no regular files):
  // treat as skill-shape so the report isn't empty.
  if (checks.length === 0) {
    checks.push({
      status: "pass",
      message: "no executable — skill-shape helper (README procedure only)",
    });
  }

  return checks;
}

// ── Command registration ──────────────────────────────────────────

export function registerHelpersCommands(program: Command): void {
  const helpers = program
    .command("helpers")
    .description("Inspect operator-authored helpers under the helpers directory (M31)");

  helpers
    .command("list")
    .description("List the helpers the agent can see, plus any the scanner skipped and why")
    .action(async () => {
      const helpersRoot = resolveDirectories().helpers;
      const result = await scanHelpers(helpersRoot);

      if (result.helpers.length === 0 && result.skipped.length === 0) {
        process.stdout.write(
          `No helpers found under ${helpersRoot}.\n` +
            `Drop a directory there with a README.md (a \`description:\` in its frontmatter is all it needs).\n`,
        );
        return;
      }

      process.stdout.write(renderHelpersList(result));
      process.stdout.write("\n");
    });

  helpers
    .command("validate <name>")
    .description("Structurally check one helper (parses, described, runnable) without executing it")
    .action(async (name: string) => {
      const helpersRoot = resolveDirectories().helpers;
      const report = await validateHelper(name, helpersRoot);

      const stream = report.ok ? process.stdout : process.stderr;
      stream.write(renderValidationReport(name, report));
      stream.write("\n");
      if (!report.ok) process.exitCode = 1;
    });
}

/** One check per form in the helper's `forms/` folder: valid (with its `/setup` line) or not. */
async function checkForms(
  slug: string,
  dirPath: string,
  secrets: readonly string[] | undefined,
): Promise<ValidationCheck[]> {
  const forms = await checkHelperForms(dirPath, secrets);
  const validCount = forms.filter((form) => form.ok).length;
  const checks: ValidationCheck[] = [];
  for (const form of forms) {
    if (form.ok) {
      const params = Object.keys(form.definition.params ?? {});
      const setup = setupCommand(slug, { name: form.name, params }, validCount === 1);
      checks.push({
        status: "pass",
        message: `form "${form.name}" is valid; open it with: ${setup}`,
      });
      const nonPortable = nonPortablePatternFields(form.definition);
      if (nonPortable.length > 0) {
        checks.push({
          status: "warn",
          message: `form "${form.name}": the pattern on ${nonPortable.join(", ")} uses lookaround or a backreference, which some chat clients can't check as the person types (the daemon still checks it)`,
        });
      }
    } else {
      checks.push({
        status: "fail",
        message: `form "${form.name}" isn't valid: ${form.problems.join("; ")}`,
      });
    }
  }
  return checks;
}
