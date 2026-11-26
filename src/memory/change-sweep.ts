/**
 * Change sweep (M56): correct memory that a change made untrue.
 *
 * A change event ("WhatsApp was removed from Sycamore, 2026-10-11", with
 * search terms) comes from the dream's `## Changes` section or from
 * `sycamore memory changes scan`. The sweep:
 *
 *   1. **Finds** every memory file that mentions an event's terms: `core.md`,
 *      every file in `long-term/` (topics and dailies) and every bio. No model
 *      call; a plain case-insensitive search.
 *   2. **Fixes** each file with one bounded call. The model sees the file with
 *      numbered lines and returns a list of line edits (replace line N, delete
 *      line N). The code validates and applies them, so a line the model
 *      doesn't name can't change.
 *   3. **Flags** operator-owned files (`SOUL.md`, `SAFETY.md`) that mention a
 *      change. They're never edited; the event's record and the log say which
 *      file needs the operator.
 *
 * An event whose terms match too many files is skipped as too broad. A file
 * whose edits fail validation, or whose call fails, leaves its events pending
 * for the next sweep, up to `MAX_ATTEMPTS`. Every write is vault-snapshotted.
 *
 * The caller holds the dream/housekeeping lock.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Knex } from "knex";
import { MEMORY_CHANGES_DEFAULTS } from "../constants.js";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { log } from "../lib/log.js";
import { resolveAlias, type AliasMap } from "../providers/aliases.js";
import { getProvider } from "../providers/base.js";
import { THINKING_MODES } from "../providers/thinking.js";
import type { PrunePolicy, Vault } from "../vault/index.js";
import {
  listPendingMemoryChanges,
  markMemoryChangeApplied,
  markMemoryChangeSkipped,
  recordMemoryChangeFailure,
  MEMORY_CHANGE_STATUS,
  type MemoryChange,
  type MemoryChangeInput,
} from "./changes-store.js";
import { loadConsolidationPrompt } from "./consolidation-prompt.js";

const FIX_PROMPT_FILE = "memory-change-fix-prompt.md";
const SCAN_PROMPT_FILE = "memory-change-scan-prompt.md";
const RULES_PROMPT_FILE = "memory-change-rules.md";

const CHANGES_HEADING = /^##\s+changes\s*$/i;
const ANY_SECTION_HEADING = /^##\s+/;
const CHANGE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEADING_LEVEL = /^(#{1,6})\s/;
const KEEP_MARKER = "<!-- keep -->";
const FRONTMATTER_DELIMITER = "---";
const SUMMARY_KEY = "summary:";
const EDITS_BLOCK = /<<<EDITS>>>\s*([\s\S]*?)\s*<<<END>>>/;
const NO_CHANGES_TEXT = "(none)";

export const EDIT_ACTION = {
  replace: "replace",
  delete: "delete",
} as const;
export type EditAction = (typeof EDIT_ACTION)[keyof typeof EDIT_ACTION];

export const MEMORY_FILE_KIND = {
  core: "core",
  longTerm: "long-term",
  bio: "bio",
  operator: "operator",
} as const;
export type MemoryFileKind = (typeof MEMORY_FILE_KIND)[keyof typeof MEMORY_FILE_KIND];

// ── Parsing change lines ─────────────────────────────────────────

/**
 * Parse one `- YYYY-MM-DD | summary | term, term` line. Returns null for
 * anything that isn't a well-formed change line (the caller logs the count).
 */
export function parseChangeLine(line: string): MemoryChangeInput | null {
  const body = line.trim().replace(/^[-*]\s+/, "");
  const parts = body.split("|").map((part) => part.trim());
  if (parts.length !== 3) return null;

  const [changedOn, summary, termList] = parts as [string, string, string];
  const isDateValid = CHANGE_DATE.test(changedOn);
  if (!isDateValid || summary.length === 0) return null;

  const terms = termList
    .split(",")
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
  if (terms.length === 0) return null;

  return { changedOn, summary, terms };
}

/**
 * The lines of a reply's `## Changes` section, up to the next `##` heading.
 * Returns an empty list when there's no such section.
 */
export function changesSectionLines(text: string): string[] {
  const lines: string[] = [];
  let isInSection = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (CHANGES_HEADING.test(trimmed)) {
      isInSection = true;
      continue;
    }
    if (isInSection && ANY_SECTION_HEADING.test(trimmed)) break;
    const isChangeLine = isInSection && /^[-*]\s+/.test(trimmed);
    if (isChangeLine) lines.push(trimmed);
  }
  return lines;
}

/** Parse every well-formed line of a `## Changes` section. Malformed lines are logged and dropped. */
export function parseChangesSection(text: string): MemoryChangeInput[] {
  const lines = changesSectionLines(text);
  const parsed: MemoryChangeInput[] = [];
  for (const line of lines) {
    const change = parseChangeLine(line);
    if (change) {
      parsed.push(change);
    } else {
      log.warn("memory changes: dropping a malformed change line", { line });
    }
  }
  return parsed;
}

/** Render known changes for a prompt: one `- date | summary` line each, or "(none)". */
export function renderKnownChanges(changes: readonly MemoryChangeInput[]): string {
  if (changes.length === 0) return NO_CHANGES_TEXT;
  return changes.map((change) => `- ${change.changedOn} | ${change.summary}`).join("\n");
}

/** The shared "what counts as a change event" rules, for the dream and scan prompts. */
export function loadChangeRules(strategyName: string): string {
  return loadConsolidationPrompt(strategyName, RULES_PROMPT_FILE);
}

// ── Finding affected files ───────────────────────────────────────

export interface MemoryFile {
  /** Absolute path. */
  path: string;
  /** Short name for prompts, logs and results: `core.md`, `long-term/x.md`, `address-book/y.md`. */
  label: string;
  kind: MemoryFileKind;
  content: string;
}

export interface MemoryRoots {
  /** The memory directory: holds `core.md` and `long-term/`. */
  memoryDir: string;
  addressBookDir: string;
  /** Operator-owned files to flag but never edit (`SOUL.md`, `SAFETY.md`). */
  operatorFiles: string[];
  /** Absolute paths to leave alone, such as the daily the dream has just written. */
  skipPaths?: string[];
}

function markdownFilesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
}

/** Every file the sweep may read, with its content. */
export function collectMemoryFiles(roots: MemoryRoots): MemoryFile[] {
  const skip = new Set(roots.skipPaths ?? []);
  const files: MemoryFile[] = [];
  const add = (path: string, label: string, kind: MemoryFileKind): void => {
    if (skip.has(path) || !existsSync(path)) return;
    files.push({ path, label, kind, content: readFileSync(path, "utf-8") });
  };

  add(join(roots.memoryDir, "core.md"), "core.md", MEMORY_FILE_KIND.core);
  const longTermDir = join(roots.memoryDir, "long-term");
  for (const name of markdownFilesIn(longTermDir)) {
    add(join(longTermDir, name), `long-term/${name}`, MEMORY_FILE_KIND.longTerm);
  }
  for (const name of markdownFilesIn(roots.addressBookDir)) {
    add(join(roots.addressBookDir, name), `address-book/${name}`, MEMORY_FILE_KIND.bio);
  }
  for (const path of roots.operatorFiles) {
    add(path, basename(path), MEMORY_FILE_KIND.operator);
  }
  return files;
}

/** Whether a file mentions any of a change's terms (case-insensitive). */
export function fileMentionsChange(file: MemoryFile, change: MemoryChangeInput): boolean {
  const haystack = file.content.toLowerCase();
  return change.terms.some((term) => haystack.includes(term.toLowerCase()));
}

// ── Line edits ───────────────────────────────────────────────────

export interface LineEdit {
  /** 1-based line number. */
  line: number;
  action: EditAction;
  /** The replacement, for `replace`. */
  text?: string;
}

interface SplitFile {
  lines: string[];
  hasTrailingNewline: boolean;
}

function splitFile(content: string): SplitFile {
  const hasTrailingNewline = content.endsWith("\n");
  const body = hasTrailingNewline ? content.slice(0, -1) : content;
  return { lines: body.split("\n"), hasTrailingNewline };
}

/** The file with `N| ` before each line, for the fix prompt. */
export function numberLines(content: string): string {
  const { lines } = splitFile(content);
  return lines.map((line, index) => `${index + 1}| ${line}`).join("\n");
}

/** 0-based index of the closing frontmatter delimiter, or -1 when there's no frontmatter. */
function frontmatterEnd(lines: readonly string[]): number {
  if (lines[0]?.trim() !== FRONTMATTER_DELIMITER) return -1;
  for (let index = 1; index < lines.length; index++) {
    if (lines[index]?.trim() === FRONTMATTER_DELIMITER) return index;
  }
  return -1;
}

/** Pull the JSON edit list out of a fix reply. Throws when it's missing or isn't an array. */
export function parseEditReply(reply: string): unknown[] {
  const match = reply.match(EDITS_BLOCK);
  if (!match) throw new Error("reply has no <<<EDITS>>> block");
  const parsed: unknown = JSON.parse(match[1] ?? "");
  if (!Array.isArray(parsed)) throw new Error("edit list isn't a JSON array");
  return parsed;
}

/** An edit the validator set aside rather than apply, with the reason. */
export interface DroppedEdit {
  line: number;
  reason: string;
}

export interface ValidatedEdits {
  edits: LineEdit[];
  /** Edits to protected lines, left out (the rest still apply). */
  dropped: DroppedEdit[];
}

/**
 * Why an edit to a protected line can't be applied, or null when it can.
 * Headings can be renamed but not removed: a replacement must be a heading at
 * the same level that keeps any `<!-- keep -->` marker. In frontmatter only the
 * `summary:` line may change, and only into another `summary:` line.
 */
function protectedLineProblem(
  original: string,
  edit: LineEdit,
  isInFrontmatter: boolean,
): string | null {
  const trimmed = original.trim();
  const isSummaryLine = isInFrontmatter && trimmed.startsWith(SUMMARY_KEY);
  if (isInFrontmatter && !isSummaryLine) return "frontmatter can't be edited";
  if (isSummaryLine) {
    if (edit.action === EDIT_ACTION.delete) return "the summary can't be deleted";
    const isStillSummary = (edit.text ?? "").trim().startsWith(SUMMARY_KEY);
    return isStillSummary ? null : "the summary must stay a summary line";
  }

  const heading = trimmed.match(HEADING_LEVEL);
  if (!heading) return null;
  if (edit.action === EDIT_ACTION.delete) return "a heading can't be deleted";
  const replacementLevel = (edit.text ?? "").trim().match(HEADING_LEVEL)?.[1];
  if (replacementLevel !== heading[1]) return "a heading must stay a heading at the same level";
  const hasKeepMarker = trimmed.includes(KEEP_MARKER);
  if (hasKeepMarker && !(edit.text ?? "").includes(KEEP_MARKER)) {
    return `a heading must keep its ${KEEP_MARKER} marker`;
  }
  return null;
}

/**
 * Check a model's edit list against the file and return it typed.
 *
 * A malformed list throws, so nothing in the file is written: an edit naming a
 * line out of range or twice, an unknown action, a replacement that isn't one
 * non-empty line, or more than `MAX_EDIT_SHARE` of the file's non-blank lines.
 * Those mean the model lost track of the file.
 *
 * An edit to a protected line (see {@link protectedLineProblem}) is only
 * dropped, and the rest still apply: a model that tries to delete a heading
 * above two stale bullets has still fixed the bullets.
 */
export function validateEdits(content: string, rawEdits: readonly unknown[]): ValidatedEdits {
  const { lines } = splitFile(content);
  const fmEnd = frontmatterEnd(lines);
  const seen = new Set<number>();
  const edits: LineEdit[] = [];
  const dropped: DroppedEdit[] = [];

  for (const raw of rawEdits) {
    if (typeof raw !== "object" || raw === null) throw new Error("an edit isn't an object");
    const candidate = raw as { line?: unknown; action?: unknown; text?: unknown };

    const lineNumber = candidate.line;
    const isLineValid =
      typeof lineNumber === "number" &&
      Number.isInteger(lineNumber) &&
      lineNumber >= 1 &&
      lineNumber <= lines.length;
    if (!isLineValid) throw new Error(`line ${String(lineNumber)} is out of range`);
    if (seen.has(lineNumber)) throw new Error(`line ${lineNumber} is edited twice`);
    seen.add(lineNumber);

    const action = candidate.action;
    if (action !== EDIT_ACTION.replace && action !== EDIT_ACTION.delete) {
      throw new Error(`line ${lineNumber}: unknown action ${String(action)}`);
    }

    let edit: LineEdit = { line: lineNumber, action };
    if (action === EDIT_ACTION.replace) {
      const text = candidate.text;
      const isTextValid =
        typeof text === "string" && text.trim().length > 0 && !text.includes("\n");
      if (!isTextValid) {
        throw new Error(`line ${lineNumber}: a replacement must be one non-empty line`);
      }
      edit = { line: lineNumber, action, text };
    }

    const isInFrontmatter = fmEnd >= 0 && lineNumber - 1 <= fmEnd;
    const problem = protectedLineProblem(lines[lineNumber - 1] ?? "", edit, isInFrontmatter);
    if (problem) {
      dropped.push({ line: lineNumber, reason: problem });
      continue;
    }
    edits.push(edit);
  }

  const nonBlankLines = lines.filter((line) => line.trim().length > 0).length;
  const maxEdits = Math.max(1, Math.floor(nonBlankLines * MEMORY_CHANGES_DEFAULTS.MAX_EDIT_SHARE));
  if (edits.length > maxEdits) {
    throw new Error(`${edits.length} edits is more than half the file's ${nonBlankLines} lines`);
  }
  return { edits: edits.sort((a, b) => a.line - b.line), dropped };
}

/** Apply validated edits. Untouched lines come through byte for byte. */
export function applyEdits(content: string, edits: readonly LineEdit[]): string {
  const { lines, hasTrailingNewline } = splitFile(content);
  const byLine = new Map(edits.map((edit) => [edit.line, edit]));
  const out: string[] = [];
  for (const [index, line] of lines.entries()) {
    const edit = byLine.get(index + 1);
    if (!edit) {
      out.push(line);
      continue;
    }
    if (edit.action === EDIT_ACTION.replace && edit.text !== undefined) {
      out.push(edit.text);
    }
  }
  const joined = out.join("\n");
  return hasTrailingNewline ? `${joined}\n` : joined;
}

// ── Model calls ──────────────────────────────────────────────────

export interface ChangeModelDeps {
  aliases: AliasMap;
  strategyName: string;
}

export interface ChangeModelConfig {
  modelAlias: string;
  temperature: number;
}

async function callModel(
  deps: ChangeModelDeps,
  config: ChangeModelConfig,
  system: string,
  user: string,
  maxTokens: number,
): Promise<string> {
  const resolved = resolveAlias(config.modelAlias, deps.aliases);
  const provider = getProvider(resolved.target.provider);
  if (!provider) {
    throw new Error(
      `provider ${resolved.target.provider} not found for alias ${config.modelAlias}`,
    );
  }
  const response = await provider.send({
    target: resolved.target,
    system: [{ text: system }],
    messages: [{ role: "user", content: user }],
    tools: [],
    maxTokens,
    temperature: config.temperature,
    thinking: THINKING_MODES.minimal,
  });
  if (response.stopReason === "max_tokens") {
    throw new Error(`reply was cut off at ${maxTokens} tokens`);
  }
  return response.content
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

/** Ask the model for one file's edits, validated. Throws when the reply is unusable. */
async function proposeEdits(
  deps: ChangeModelDeps,
  config: ChangeModelConfig,
  file: MemoryFile,
  changes: readonly MemoryChange[],
): Promise<LineEdit[]> {
  const system = loadConsolidationPrompt(deps.strategyName, FIX_PROMPT_FILE, {
    changes: changes.map((change) => `- ${change.changedOn}: ${change.summary}`).join("\n"),
    file_name: file.label,
  });
  const reply = await callModel(
    deps,
    config,
    system,
    numberLines(file.content),
    MEMORY_CHANGES_DEFAULTS.FIX_MAX_TOKENS,
  );
  const { edits, dropped } = validateEdits(file.content, parseEditReply(reply));
  for (const edit of dropped) {
    log.warn("memory changes: dropped an edit to a protected line", {
      file: file.label,
      line: edit.line,
      reason: edit.reason,
    });
  }
  return edits;
}

/**
 * Find change events in some memory notes. One call per note, oldest first;
 * each call sees the changes already known, including those found earlier in
 * the same scan, so the same change isn't listed once per note.
 */
export async function scanForChanges(
  deps: ChangeModelDeps,
  config: ChangeModelConfig,
  notes: readonly { label: string; content: string }[],
  known: readonly MemoryChangeInput[],
): Promise<MemoryChangeInput[]> {
  const rules = loadChangeRules(deps.strategyName);
  const found: MemoryChangeInput[] = [];
  for (const note of notes) {
    const system = loadConsolidationPrompt(deps.strategyName, SCAN_PROMPT_FILE, {
      change_rules: rules,
      known_changes: renderKnownChanges([...known, ...found]),
    });
    const reply = await callModel(
      deps,
      config,
      system,
      `Note: ${note.label}\n\n${note.content}`,
      MEMORY_CHANGES_DEFAULTS.SCAN_MAX_TOKENS,
    );
    const changes = parseChangesSection(reply);
    log.info("memory changes: scanned a note", { note: note.label, found: changes.length });
    found.push(...changes);
  }
  return found;
}

// ── The sweep ────────────────────────────────────────────────────

export interface ChangeSweepDeps extends ChangeModelDeps, MemoryRoots {
  db: Knex;
  vault?: Vault;
  prunePolicy?: PrunePolicy;
}

export interface ChangeSweepConfig extends ChangeModelConfig {
  /** Propose edits but write nothing and leave every event as it was. */
  dryRun: boolean;
}

/** One file's outcome, for the CLI and logs. */
export interface FileSweepReport {
  label: string;
  /** Ids of the events that matched this file. */
  changeIds: string[];
  /** The edits, each with the line it replaces or deletes. */
  edits: (LineEdit & { before: string })[];
  /** Why the file was left alone, when its call or validation failed. */
  error?: string;
}

export interface ChangeSweepResult {
  /** The pending events the sweep worked on. */
  changes: MemoryChange[];
  files: FileSweepReport[];
  /** Operator-owned files that mention a change, by event id. */
  flagged: Map<string, string[]>;
  /** Events skipped as too broad, with the number of files they matched. */
  tooBroad: { id: string; files: number }[];
  applied: number;
  failed: number;
}

function writeWithVault(deps: ChangeSweepDeps, path: string, content: string): void {
  if (deps.vault && existsSync(path)) deps.vault.backup(path);
  atomicWriteFileSync(path, content);
  if (deps.vault && deps.prunePolicy) deps.vault.prune(path, deps.prunePolicy);
}

/**
 * Work through every pending change event. Never throws for one file's
 * failure: that file's events stay pending (or fail at the attempt cap) and
 * the rest carry on.
 */
export async function runChangeSweep(
  deps: ChangeSweepDeps,
  config: ChangeSweepConfig,
): Promise<ChangeSweepResult> {
  const result: ChangeSweepResult = {
    changes: [],
    files: [],
    flagged: new Map(),
    tooBroad: [],
    applied: 0,
    failed: 0,
  };

  const pending = await listPendingMemoryChanges(deps.db);
  if (pending.length === 0) return result;

  const files = collectMemoryFiles(deps);
  const editable = files.filter((file) => file.kind !== MEMORY_FILE_KIND.operator);
  const operator = files.filter((file) => file.kind === MEMORY_FILE_KIND.operator);

  // Match each event to the files that mention it; skip the too-broad ones.
  const changesByFile = new Map<string, MemoryChange[]>();
  const live: MemoryChange[] = [];
  for (const change of pending) {
    const matched = editable.filter((file) => fileMentionsChange(file, change));
    if (matched.length > MEMORY_CHANGES_DEFAULTS.MAX_FILES_PER_EVENT) {
      result.tooBroad.push({ id: change.id, files: matched.length });
      log.warn("memory changes: terms match too many files, skipping the event", {
        change: change.summary,
        terms: change.terms,
        files: matched.length,
        max: MEMORY_CHANGES_DEFAULTS.MAX_FILES_PER_EVENT,
      });
      if (!config.dryRun) {
        await markMemoryChangeSkipped(
          deps.db,
          change.id,
          `terms matched ${matched.length} files (more than ${MEMORY_CHANGES_DEFAULTS.MAX_FILES_PER_EVENT})`,
        );
      }
      continue;
    }
    live.push(change);
    for (const file of matched) {
      const forFile = changesByFile.get(file.path) ?? [];
      forFile.push(change);
      changesByFile.set(file.path, forFile);
    }
    const flaggedFiles = operator
      .filter((file) => fileMentionsChange(file, change))
      .map((file) => file.label);
    if (flaggedFiles.length > 0) {
      result.flagged.set(change.id, flaggedFiles);
      log.warn("memory changes: an operator-owned file mentions a change and needs the operator", {
        change: change.summary,
        files: flaggedFiles,
      });
    }
  }
  result.changes = live;

  // One call per affected file, a few at a time. Each file is independent;
  // the events are settled once every file is done.
  const editedByChange = new Map<string, string[]>();
  const errorsByChange = new Map<string, string[]>();
  const jobs: { file: MemoryFile; changes: MemoryChange[]; report: FileSweepReport }[] = [];
  for (const file of editable) {
    const changes = changesByFile.get(file.path);
    if (!changes) continue;
    const report: FileSweepReport = {
      label: file.label,
      changeIds: changes.map((change) => change.id),
      edits: [],
    };
    result.files.push(report);
    jobs.push({ file, changes, report });
  }

  const fixFile = async (job: (typeof jobs)[number]): Promise<void> => {
    const { file, changes, report } = job;
    try {
      const edits = await proposeEdits(deps, config, file, changes);
      const { lines } = splitFile(file.content);
      report.edits = edits.map((edit) => ({ ...edit, before: lines[edit.line - 1] ?? "" }));
      if (edits.length > 0 && !config.dryRun) {
        writeWithVault(deps, file.path, applyEdits(file.content, edits));
        log.info("memory changes: corrected a file", { file: file.label, edits: edits.length });
      }
      if (edits.length > 0) {
        for (const change of changes) {
          const edited = editedByChange.get(change.id) ?? [];
          edited.push(file.label);
          editedByChange.set(change.id, edited);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      report.error = message;
      log.warn("memory changes: leaving a file unchanged, its events will be retried", {
        file: file.label,
        error: message,
      });
      for (const change of changes) {
        const errors = errorsByChange.get(change.id) ?? [];
        errors.push(`${file.label}: ${message}`);
        errorsByChange.set(change.id, errors);
      }
    }
  };

  let nextJob = 0;
  const worker = async (): Promise<void> => {
    while (nextJob < jobs.length) {
      const job = jobs[nextJob];
      nextJob += 1;
      if (job) await fixFile(job);
    }
  };
  const workerCount = Math.min(MEMORY_CHANGES_DEFAULTS.FIX_CONCURRENCY, jobs.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (config.dryRun) return result;

  // Settle each event. A retried event keeps the files its earlier attempts
  // edited, so its record lists everything it changed.
  for (const change of live) {
    const editedBefore = change.result?.edited ?? [];
    const edited = [...new Set([...editedBefore, ...(editedByChange.get(change.id) ?? [])])];
    const flagged = result.flagged.get(change.id) ?? [];
    const errors = errorsByChange.get(change.id);
    if (errors) {
      const status = await recordMemoryChangeFailure(deps.db, change, {
        edited,
        flagged,
        reason: errors.join("; "),
      });
      if (status !== MEMORY_CHANGE_STATUS.pending) result.failed += 1;
      continue;
    }
    await markMemoryChangeApplied(deps.db, change.id, { edited, flagged });
    result.applied += 1;
    log.info("memory changes: applied", {
      change: change.summary,
      edited: edited.length,
      flagged: flagged.length,
    });
  }
  return result;
}
