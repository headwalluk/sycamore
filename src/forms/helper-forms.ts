/**
 * Forms a helper ships in `<helper>/forms/<name>.json`, checked against the form profile with the
 * helper's own `secrets` list. Read fresh each time, so an edited form takes effect at once.
 *
 * No logger or config: `sycamore helpers validate` and `components install` use this too.
 */

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { rethrowUnlessErrno, rethrowUnlessSyntaxError } from "../lib/expected-errors.js";
import { parseFormDefinition, type FormDefinition, type ParseOptions } from "./definition.js";

export const HELPER_FORMS_DIR = "forms";
const FORM_FILE_SUFFIX = ".json";
export const HELPER_FORM_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

export type HelperFormCheck = { name: string; file: string } & (
  { ok: true; definition: FormDefinition } | { ok: false; problems: string[] }
);

/** A valid form as the agent's helper list shows it. */
export interface HelperFormSummary {
  name: string;
  params: string[];
}

function optionsFor(helperSecrets: readonly string[] | undefined): ParseOptions {
  return { source: "helper", helperSecrets: helperSecrets ?? [] };
}

/** The `.json` files in a helper's forms folder, sorted; none when there's no folder. */
async function formFiles(helperDir: string): Promise<string[]> {
  let entries: string[] = [];
  try {
    entries = await readdir(join(helperDir, HELPER_FORMS_DIR));
  } catch (error) {
    rethrowUnlessErrno(error, "ENOENT", "ENOTDIR");
  }
  return entries.filter((entry) => entry.endsWith(FORM_FILE_SUFFIX)).sort();
}

/** Read and check one form file. */
async function checkFormFile(
  helperDir: string,
  file: string,
  helperSecrets: readonly string[] | undefined,
): Promise<HelperFormCheck> {
  const name = file.slice(0, -FORM_FILE_SUFFIX.length);
  const path = join(helperDir, HELPER_FORMS_DIR, file);
  let check: HelperFormCheck;
  if (!HELPER_FORM_NAME_PATTERN.test(name)) {
    check = {
      name,
      file: path,
      ok: false,
      problems: [`the file name must match ${String(HELPER_FORM_NAME_PATTERN)} before ".json"`],
    };
  } else {
    let raw: unknown;
    let parseProblem: string | undefined;
    try {
      raw = JSON.parse(await readFile(path, "utf-8"));
    } catch (error) {
      rethrowUnlessSyntaxError(error);
      parseProblem = `not valid JSON: ${error instanceof Error ? error.message : String(error)}`;
    }
    const parsed =
      parseProblem === undefined ? parseFormDefinition(raw, optionsFor(helperSecrets)) : undefined;
    if (parsed === undefined) {
      check = { name, file: path, ok: false, problems: [parseProblem ?? "unreadable"] };
    } else if (parsed.ok) {
      check = { name, file: path, ok: true, definition: parsed.definition };
    } else {
      check = { name, file: path, ok: false, problems: parsed.problems };
    }
  }
  return check;
}

/** Check every form a helper ships, valid or not. */
export async function checkHelperForms(
  helperDir: string,
  helperSecrets: readonly string[] | undefined,
): Promise<HelperFormCheck[]> {
  const checks: HelperFormCheck[] = [];
  for (const file of await formFiles(helperDir)) {
    checks.push(await checkFormFile(helperDir, file, helperSecrets));
  }
  return checks;
}

/** The helper's valid forms, with the params each needs. */
export async function summariseHelperForms(
  helperDir: string,
  helperSecrets: readonly string[] | undefined,
): Promise<HelperFormSummary[]> {
  const checks = await checkHelperForms(helperDir, helperSecrets);
  const summaries: HelperFormSummary[] = [];
  for (const check of checks) {
    if (check.ok) {
      summaries.push({ name: check.name, params: Object.keys(check.definition.params ?? {}) });
    }
  }
  return summaries;
}

export type LoadHelperFormResult =
  { ok: true; definition: FormDefinition } | { ok: false; problem: string };

/**
 * Load one of a helper's forms by name. Without a name, the helper's only form; with several,
 * the problem lists them.
 */
export async function loadHelperForm(
  helperDir: string,
  helperSlug: string,
  helperSecrets: readonly string[] | undefined,
  name: string | undefined,
): Promise<LoadHelperFormResult> {
  const files = await formFiles(helperDir);
  const names = files.map((file) => file.slice(0, -FORM_FILE_SUFFIX.length));
  const chosen = name ?? (names.length === 1 ? names[0] : undefined);
  let result: LoadHelperFormResult;
  if (names.length === 0) {
    result = { ok: false, problem: `The ${helperSlug} helper has no forms.` };
  } else if (chosen === undefined) {
    result = {
      ok: false,
      problem: `The ${helperSlug} helper has several forms; name one: ${names.join(", ")}.`,
    };
  } else if (!names.includes(chosen)) {
    result = {
      ok: false,
      problem: `The ${helperSlug} helper has no form "${chosen}". Its forms: ${names.join(", ")}.`,
    };
  } else {
    const check = await checkFormFile(helperDir, `${chosen}${FORM_FILE_SUFFIX}`, helperSecrets);
    result = check.ok
      ? { ok: true, definition: check.definition }
      : {
          ok: false,
          problem: `The ${helperSlug} helper's "${chosen}" form isn't valid: ${check.problems.join("; ")}. Run sycamore helpers validate ${helperSlug}.`,
        };
  }
  return result;
}

/** The `/setup` line a person types in chat to open one of a helper's forms. */
export function setupCommand(
  helperSlug: string,
  form: HelperFormSummary,
  isOnlyForm: boolean,
): string {
  const parts = ["/setup", helperSlug];
  if (!isOnlyForm) parts.push(form.name);
  for (const param of form.params) parts.push(`${param}=<${param}>`);
  return parts.join(" ");
}
