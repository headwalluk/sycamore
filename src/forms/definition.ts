/**
 * Form definitions: Sycamore's strict profile of JSON Schema (the fields) and the JSON Forms UI
 * schema (the layout). Definitions come from the model or from a helper's `forms/*.json`, so
 * everything is checked against an allow-list and every problem is reported at once. Also
 * substitutes a helper form's `{param}` placeholders and checks submitted values.
 *
 * No imports beyond the secret-name rule: the CLI's `helpers validate` uses this before config.
 */

import { SECRET_NAME_MAX_LENGTH, SECRET_NAME_PATTERN } from "../secrets/validation.js";

// ── Limits ────────────────────────────────────────────────────────

export const FORM_LIMITS = {
  TITLE_MAX_CHARS: 80,
  PURPOSE_MAX_CHARS: 300,
  SUBMIT_LABEL_MAX_CHARS: 24,
  DESCRIPTION_MAX_CHARS: 300,
  MAX_PROPERTIES: 30,
  STRING_MAX_LENGTH_CEILING: 4096,
  STRING_DEFAULT_MAX_LENGTH: 1024,
  PATTERN_MAX_CHARS: 200,
  ENUM_MAX_OPTIONS: 50,
  ENUM_OPTION_MAX_CHARS: 80,
  MAX_CATEGORIES: 10,
  MAX_UI_DEPTH: 4,
  MAX_DEFINITION_BYTES: 32 * 1024,
  MAX_PARAMS: 5,
  PARAM_VALUE_MAX_CHARS: 40,
} as const;

/** A field or param name; secret fields must also be valid secret names. */
const PROPERTY_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PARAM_NAME_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
/** A param's value becomes part of a secret name, so it follows the same alphabet. */
const PARAM_VALUE_PATTERN = /^[a-z0-9][a-z0-9_]{0,39}$/;
/** `{site}` in a name or text. */
const PLACEHOLDER = /\{([a-z][a-z0-9_]{0,31})\}/g;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_SHAPE = /^\+?[0-9 ()\-.]{5,30}$/;
const PHONE_MIN_DIGITS = 5;
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:"]);
/** Float tolerance for `multipleOf` (0.1 + 0.2 is not 0.3). */
const MULTIPLE_OF_EPSILON = 1e-9;
/** Characters below this code point (space) are control characters. */
const CONTROL_CHARACTER_LIMIT = 0x20;

export const FIELD_FORMATS = ["uri", "email", "phone", "date", "secret"] as const;
export type FieldFormat = (typeof FIELD_FORMATS)[number];

export const FIELD_TYPES = ["string", "integer", "number", "boolean"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const UI_ELEMENT_TYPES = [
  "VerticalLayout",
  "HorizontalLayout",
  "Group",
  "Control",
  "Categorization",
  "Category",
] as const;

// ── Types ─────────────────────────────────────────────────────────

export interface FormOption {
  const: string;
  title: string;
}

export interface FormField {
  type: FieldType;
  title: string;
  description?: string;
  default?: string | number | boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: FieldFormat;
  minimum?: number;
  maximum?: number;
  multipleOf?: number;
  enum?: string[];
  oneOf?: FormOption[];
  /** Secret fields of a helper form: the environment variable the helper reads it from. */
  "x-sycamore-env"?: string;
}

export interface FormSchema {
  type: "object";
  properties: Record<string, FormField>;
  required?: string[];
}

export interface FormControl {
  type: "Control";
  scope: string;
  label?: string;
  options?: { multi?: boolean };
}

export interface FormLayout {
  type: "VerticalLayout" | "HorizontalLayout";
  elements: FormUiElement[];
}

export interface FormGroup {
  type: "Group";
  label: string;
  elements: FormUiElement[];
}

export interface FormCategory {
  type: "Category";
  label: string;
  elements: FormUiElement[];
}

export interface FormCategorization {
  type: "Categorization";
  options?: { variant?: "tabs" | "stepper" };
  elements: FormCategory[];
}

export type FormUiElement = FormControl | FormLayout | FormGroup | FormCategorization;

export interface FormParam {
  title: string;
  description?: string;
}

export interface FormDefinition {
  title: string;
  purpose: string;
  submit_label?: string;
  /** Helper forms only: values supplied when the form is opened. */
  params?: Record<string, FormParam>;
  schema: FormSchema;
  ui: FormUiElement;
}

export type FormSource = "agent" | "helper";

export type ParseResult =
  { ok: true; definition: FormDefinition } | { ok: false; problems: string[] };

export interface ParseOptions {
  source: FormSource;
  /** For helper forms: the env-var names in the helper's frontmatter `secrets`. */
  helperSecrets?: readonly string[];
}

// ── Small readers ─────────────────────────────────────────────────

type Raw = Record<string, unknown>;

function isPlainObject(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Problems found so far, each prefixed with where it was found. */
class Problems {
  readonly list: string[] = [];

  add(where: string, message: string): void {
    this.list.push(where ? `${where}: ${message}` : message);
  }
}

function checkKeys(raw: Raw, allowed: readonly string[], where: string, problems: Problems): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      problems.add(where, `"${key}" isn't allowed here`);
    }
  }
}

function readText(
  raw: Raw,
  key: string,
  maxChars: number,
  where: string,
  problems: Problems,
  isRequired: boolean,
): string | undefined {
  const value = raw[key];
  let text: string | undefined;
  if (value === undefined) {
    if (isRequired) problems.add(where, `"${key}" is required`);
  } else if (typeof value !== "string" || value.trim().length === 0) {
    problems.add(where, `"${key}" must be a non-empty string`);
  } else if (value.length > maxChars) {
    problems.add(where, `"${key}" is longer than ${maxChars} characters`);
  } else {
    text = value;
  }
  return text;
}

function readNumber(raw: Raw, key: string, where: string, problems: Problems): number | undefined {
  const value = raw[key];
  let number: number | undefined;
  if (value !== undefined) {
    if (typeof value === "number" && Number.isFinite(value)) {
      number = value;
    } else {
      problems.add(where, `"${key}" must be a number`);
    }
  }
  return number;
}

// ── Fields ────────────────────────────────────────────────────────

const COMMON_FIELD_KEYS = ["type", "title", "description", "default"];
const KEYS_BY_TYPE: Record<FieldType, readonly string[]> = {
  string: [
    ...COMMON_FIELD_KEYS,
    "minLength",
    "maxLength",
    "pattern",
    "format",
    "enum",
    "oneOf",
    "x-sycamore-env",
  ],
  integer: [...COMMON_FIELD_KEYS, "minimum", "maximum", "multipleOf"],
  number: [...COMMON_FIELD_KEYS, "minimum", "maximum", "multipleOf"],
  boolean: COMMON_FIELD_KEYS,
};

function parseOptions(raw: Raw, field: FormField, where: string, problems: Problems): void {
  const enumValue = raw.enum;
  const oneOfValue = raw.oneOf;
  if (enumValue !== undefined && oneOfValue !== undefined) {
    problems.add(where, `use "enum" or "oneOf", not both`);
  }
  if (enumValue !== undefined) {
    const isList =
      Array.isArray(enumValue) &&
      enumValue.length > 0 &&
      enumValue.length <= FORM_LIMITS.ENUM_MAX_OPTIONS &&
      enumValue.every(
        (option) =>
          typeof option === "string" &&
          option.length > 0 &&
          option.length <= FORM_LIMITS.ENUM_OPTION_MAX_CHARS,
      );
    if (isList) {
      field.enum = enumValue as string[];
    } else {
      problems.add(
        where,
        `"enum" must be 1–${FORM_LIMITS.ENUM_MAX_OPTIONS} strings of up to ${FORM_LIMITS.ENUM_OPTION_MAX_CHARS} characters`,
      );
    }
  }
  if (oneOfValue !== undefined) {
    const options: FormOption[] = [];
    const isList =
      Array.isArray(oneOfValue) &&
      oneOfValue.length > 0 &&
      oneOfValue.length <= FORM_LIMITS.ENUM_MAX_OPTIONS;
    for (const option of isList ? (oneOfValue as unknown[]) : []) {
      const isOption =
        isPlainObject(option) &&
        Object.keys(option).every((key) => key === "const" || key === "title") &&
        typeof option.const === "string" &&
        option.const.length > 0 &&
        option.const.length <= FORM_LIMITS.ENUM_OPTION_MAX_CHARS &&
        typeof option.title === "string" &&
        option.title.length > 0 &&
        option.title.length <= FORM_LIMITS.ENUM_OPTION_MAX_CHARS;
      if (isOption) {
        options.push({ const: option.const as string, title: option.title as string });
      }
    }
    const isValid = isList && options.length === (oneOfValue as unknown[]).length;
    if (isValid) {
      field.oneOf = options;
    } else {
      problems.add(
        where,
        `"oneOf" must be 1–${FORM_LIMITS.ENUM_MAX_OPTIONS} objects of { const, title }`,
      );
    }
  }
}

function parseStringField(
  raw: Raw,
  field: FormField,
  where: string,
  problems: Problems,
  options: ParseOptions,
): void {
  const format = raw.format;
  if (format !== undefined) {
    if (typeof format === "string" && (FIELD_FORMATS as readonly string[]).includes(format)) {
      field.format = format as FieldFormat;
    } else {
      problems.add(where, `"format" must be one of ${FIELD_FORMATS.join(", ")}`);
    }
  }
  const minLength = readNumber(raw, "minLength", where, problems);
  const maxLength = readNumber(raw, "maxLength", where, problems);
  const isWholeMin = minLength === undefined || (Number.isInteger(minLength) && minLength >= 0);
  const isWholeMax =
    maxLength === undefined ||
    (Number.isInteger(maxLength) &&
      maxLength >= 1 &&
      maxLength <= FORM_LIMITS.STRING_MAX_LENGTH_CEILING);
  if (!isWholeMin) problems.add(where, `"minLength" must be a whole number of 0 or more`);
  if (!isWholeMax) {
    problems.add(
      where,
      `"maxLength" must be a whole number from 1 to ${FORM_LIMITS.STRING_MAX_LENGTH_CEILING}`,
    );
  }
  if (isWholeMin && minLength !== undefined) field.minLength = minLength;
  field.maxLength = isWholeMax && maxLength !== undefined ? maxLength : field.maxLength;

  const pattern = raw.pattern;
  if (pattern !== undefined) {
    // A pattern runs against what the person types, inside the daemon. One written by the model
    // could backtrack catastrophically, so only helper forms (installed by the operator) have them.
    if (options.source !== "helper") {
      problems.add(where, `"pattern" is only allowed in a helper's forms`);
    } else if (typeof pattern !== "string" || pattern.length > FORM_LIMITS.PATTERN_MAX_CHARS) {
      problems.add(
        where,
        `"pattern" must be a string of up to ${FORM_LIMITS.PATTERN_MAX_CHARS} characters`,
      );
    } else if (compilePattern(pattern) === undefined) {
      problems.add(where, `"pattern" isn't a valid regular expression`);
    } else {
      field.pattern = pattern;
    }
  }

  parseOptions(raw, field, where, problems);

  const env = raw["x-sycamore-env"];
  if (env !== undefined) {
    const isSecretField = field.format === "secret";
    const isKnown = typeof env === "string" && (options.helperSecrets ?? []).includes(env);
    if (options.source !== "helper") {
      problems.add(where, `"x-sycamore-env" is only allowed in a helper's forms`);
    } else if (!isSecretField) {
      problems.add(where, `"x-sycamore-env" is only allowed on a "secret" field`);
    } else if (typeof env !== "string" || !ENV_NAME_PATTERN.test(env)) {
      problems.add(where, `"x-sycamore-env" must be an environment variable name`);
    } else if (!isKnown) {
      problems.add(where, `"x-sycamore-env" ${env} isn't in the helper's "secrets" list`);
    } else {
      field["x-sycamore-env"] = env;
    }
  }
}

/** Compile a field pattern, or undefined if it isn't a valid regular expression. */
function compilePattern(pattern: string): RegExp | undefined {
  let compiled: RegExp | undefined;
  try {
    compiled = new RegExp(`^(?:${pattern})$`, "u");
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return compiled;
}

function parseField(
  raw: unknown,
  where: string,
  problems: Problems,
  options: ParseOptions,
): FormField | undefined {
  let field: FormField | undefined;
  if (!isPlainObject(raw)) {
    problems.add(where, "must be an object");
  } else if (!(FIELD_TYPES as readonly unknown[]).includes(raw.type)) {
    problems.add(where, `"type" must be one of ${FIELD_TYPES.join(", ")}`);
  } else {
    const type = raw.type as FieldType;
    checkKeys(raw, KEYS_BY_TYPE[type], where, problems);
    const title = readText(raw, "title", FORM_LIMITS.TITLE_MAX_CHARS, where, problems, true);
    const description = readText(
      raw,
      "description",
      FORM_LIMITS.DESCRIPTION_MAX_CHARS,
      where,
      problems,
      false,
    );
    field = { type, title: title ?? "" };
    if (description !== undefined) field.description = description;
    if (type === "string") {
      field.maxLength = FORM_LIMITS.STRING_DEFAULT_MAX_LENGTH;
      parseStringField(raw, field, where, problems, options);
    } else if (type !== "boolean") {
      const minimum = readNumber(raw, "minimum", where, problems);
      const maximum = readNumber(raw, "maximum", where, problems);
      const multipleOf = readNumber(raw, "multipleOf", where, problems);
      if (minimum !== undefined) field.minimum = minimum;
      if (maximum !== undefined) field.maximum = maximum;
      if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
        problems.add(where, `"minimum" is more than "maximum"`);
      }
      if (multipleOf !== undefined && multipleOf <= 0) {
        problems.add(where, `"multipleOf" must be more than 0`);
      } else if (multipleOf !== undefined) {
        field.multipleOf = multipleOf;
      }
    }
    if (raw.default !== undefined) {
      if (field.format === "secret") {
        problems.add(where, `a "secret" field can't have a default`);
      } else {
        const error = checkValue(field, raw.default);
        if (error === undefined) {
          field.default = raw.default as string | number | boolean;
        } else {
          problems.add(where, `"default" ${error}`);
        }
      }
    }
  }
  return field;
}

// ── Layout ────────────────────────────────────────────────────────

interface LayoutWalk {
  problems: Problems;
  properties: Record<string, FormField>;
  placed: Set<string>;
}

const SCOPE_PREFIX = "#/properties/";

function parseUi(
  raw: unknown,
  where: string,
  depth: number,
  walk: LayoutWalk,
): FormUiElement | undefined {
  let element: FormUiElement | undefined;
  if (depth > FORM_LIMITS.MAX_UI_DEPTH) {
    walk.problems.add(where, `layout is nested more than ${FORM_LIMITS.MAX_UI_DEPTH} deep`);
  } else if (!isPlainObject(raw) || !(UI_ELEMENT_TYPES as readonly unknown[]).includes(raw.type)) {
    walk.problems.add(where, `"type" must be one of ${UI_ELEMENT_TYPES.join(", ")}`);
  } else if (raw.type === "Control") {
    element = parseControl(raw, where, walk);
  } else if (raw.type === "Categorization") {
    element = parseCategorization(raw, where, depth, walk);
  } else if (raw.type === "Category") {
    walk.problems.add(where, `a Category can only be inside a Categorization`);
  } else {
    const isGroup = raw.type === "Group";
    checkKeys(
      raw,
      isGroup ? ["type", "label", "elements"] : ["type", "elements"],
      where,
      walk.problems,
    );
    const label = isGroup
      ? readText(raw, "label", FORM_LIMITS.TITLE_MAX_CHARS, where, walk.problems, true)
      : undefined;
    const elements = parseChildren(raw, where, depth, walk);
    element = isGroup
      ? { type: "Group", label: label ?? "", elements }
      : { type: raw.type as FormLayout["type"], elements };
  }
  return element;
}

function parseChildren(raw: Raw, where: string, depth: number, walk: LayoutWalk): FormUiElement[] {
  const elements: FormUiElement[] = [];
  if (!Array.isArray(raw.elements) || raw.elements.length === 0) {
    walk.problems.add(where, `"elements" must be a non-empty list`);
  } else {
    for (const [index, child] of raw.elements.entries()) {
      const parsed = parseUi(child, `${where}.elements[${index}]`, depth + 1, walk);
      if (parsed) elements.push(parsed);
    }
  }
  return elements;
}

function parseControl(raw: Raw, where: string, walk: LayoutWalk): FormControl | undefined {
  checkKeys(raw, ["type", "scope", "label", "options"], where, walk.problems);
  const scope = raw.scope;
  const name =
    typeof scope === "string" && scope.startsWith(SCOPE_PREFIX)
      ? scope.slice(SCOPE_PREFIX.length)
      : undefined;
  let control: FormControl | undefined;
  if (name === undefined || walk.properties[name] === undefined) {
    walk.problems.add(where, `"scope" must be "#/properties/<a field name>"`);
  } else if (walk.placed.has(name)) {
    walk.problems.add(where, `field "${name}" is placed more than once`);
  } else {
    walk.placed.add(name);
    control = { type: "Control", scope: scope as string };
    const label = readText(raw, "label", FORM_LIMITS.TITLE_MAX_CHARS, where, walk.problems, false);
    if (label !== undefined) control.label = label;
    const options = raw.options;
    if (options !== undefined) {
      const isMulti =
        isPlainObject(options) &&
        Object.keys(options).every((key) => key === "multi") &&
        typeof options.multi === "boolean";
      if (!isMulti) {
        walk.problems.add(where, `"options" may only hold "multi": true or false`);
      } else if (options.multi === true && walk.properties[name]?.type !== "string") {
        walk.problems.add(where, `"multi" is only for text fields`);
      } else {
        control.options = { multi: options.multi as boolean };
      }
    }
  }
  return control;
}

function parseCategorization(
  raw: Raw,
  where: string,
  depth: number,
  walk: LayoutWalk,
): FormCategorization | undefined {
  checkKeys(raw, ["type", "options", "elements"], where, walk.problems);
  let categorization: FormCategorization | undefined;
  if (depth !== 0) {
    walk.problems.add(where, `a Categorization can only be the top of the layout`);
  } else {
    const options = raw.options;
    const variant = isPlainObject(options) ? options.variant : undefined;
    const isVariantOk =
      options === undefined ||
      (isPlainObject(options) &&
        Object.keys(options).every((key) => key === "variant") &&
        (variant === "tabs" || variant === "stepper"));
    if (!isVariantOk) walk.problems.add(where, `"options.variant" must be "tabs" or "stepper"`);
    const categories: FormCategory[] = [];
    const list = Array.isArray(raw.elements) ? (raw.elements as unknown[]) : [];
    if (list.length === 0 || list.length > FORM_LIMITS.MAX_CATEGORIES) {
      walk.problems.add(
        where,
        `"elements" must hold 1–${FORM_LIMITS.MAX_CATEGORIES} Category elements`,
      );
    }
    for (const [index, child] of list.entries()) {
      const childWhere = `${where}.elements[${index}]`;
      if (!isPlainObject(child) || child.type !== "Category") {
        walk.problems.add(childWhere, `a Categorization holds only Category elements`);
      } else {
        checkKeys(child, ["type", "label", "elements"], childWhere, walk.problems);
        const label = readText(
          child,
          "label",
          FORM_LIMITS.TITLE_MAX_CHARS,
          childWhere,
          walk.problems,
          true,
        );
        categories.push({
          type: "Category",
          label: label ?? "",
          elements: parseChildren(child, childWhere, depth + 1, walk),
        });
      }
    }
    categorization = { type: "Categorization", elements: categories };
    if (isVariantOk && variant !== undefined) {
      categorization.options = { variant: variant as "tabs" | "stepper" };
    }
  }
  return categorization;
}

/** One vertical layout of every field, in order: the layout when a definition gives none. */
export function defaultUi(properties: Record<string, FormField>): FormLayout {
  return {
    type: "VerticalLayout",
    elements: Object.keys(properties).map((name) => ({
      type: "Control" as const,
      scope: `${SCOPE_PREFIX}${name}`,
    })),
  };
}

// ── The definition ────────────────────────────────────────────────

/** Names of the `{param}` placeholders in a string. */
function placeholdersIn(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "");
}

function parseParams(raw: unknown, problems: Problems): Record<string, FormParam> | undefined {
  let params: Record<string, FormParam> | undefined;
  if (raw !== undefined) {
    if (!isPlainObject(raw) || Object.keys(raw).length > FORM_LIMITS.MAX_PARAMS) {
      problems.add("params", `must be an object of up to ${FORM_LIMITS.MAX_PARAMS} params`);
    } else {
      params = {};
      for (const [name, value] of Object.entries(raw)) {
        const where = `params.${name}`;
        if (!PARAM_NAME_PATTERN.test(name)) {
          problems.add(where, `a param name must match ${String(PARAM_NAME_PATTERN)}`);
        } else if (!isPlainObject(value)) {
          problems.add(where, "must be an object");
        } else {
          checkKeys(value, ["title", "description"], where, problems);
          const title = readText(
            value,
            "title",
            FORM_LIMITS.TITLE_MAX_CHARS,
            where,
            problems,
            true,
          );
          const description = readText(
            value,
            "description",
            FORM_LIMITS.DESCRIPTION_MAX_CHARS,
            where,
            problems,
            false,
          );
          params[name] = { title: title ?? "" };
          if (description !== undefined) params[name].description = description;
        }
      }
    }
  }
  return params;
}

/**
 * Check a definition against the profile. Placeholders (`{site}`) are allowed only in a helper
 * form that declares those params; substitute them with `substituteParams` before showing it.
 */
export function parseFormDefinition(raw: unknown, options: ParseOptions): ParseResult {
  const problems = new Problems();
  const size = Buffer.byteLength(JSON.stringify(raw ?? null), "utf8");
  let definition: FormDefinition | undefined;
  if (size > FORM_LIMITS.MAX_DEFINITION_BYTES) {
    problems.add(
      "",
      `the definition is ${size} bytes; the limit is ${FORM_LIMITS.MAX_DEFINITION_BYTES}`,
    );
  } else if (!isPlainObject(raw)) {
    problems.add("", "the definition must be an object");
  } else {
    definition = parseDefinitionObject(raw, options, problems);
  }
  return problems.list.length === 0 && definition !== undefined
    ? { ok: true, definition }
    : { ok: false, problems: problems.list };
}

function parseDefinitionObject(
  raw: Raw,
  options: ParseOptions,
  problems: Problems,
): FormDefinition {
  checkKeys(raw, ["title", "purpose", "submit_label", "params", "schema", "ui"], "", problems);
  const title = readText(raw, "title", FORM_LIMITS.TITLE_MAX_CHARS, "", problems, true);
  const purpose = readText(raw, "purpose", FORM_LIMITS.PURPOSE_MAX_CHARS, "", problems, true);
  const submitLabel = readText(
    raw,
    "submit_label",
    FORM_LIMITS.SUBMIT_LABEL_MAX_CHARS,
    "",
    problems,
    false,
  );
  if (raw.params !== undefined && options.source !== "helper") {
    problems.add("params", "only a helper's forms take params");
  }
  const params = options.source === "helper" ? parseParams(raw.params, problems) : undefined;
  const declared = new Set(Object.keys(params ?? {}));

  const properties: Record<string, FormField> = {};
  const schema = raw.schema;
  let required: string[] = [];
  if (!isPlainObject(schema) || schema.type !== "object" || !isPlainObject(schema.properties)) {
    problems.add("schema", `must be { "type": "object", "properties": { … } }`);
  } else {
    checkKeys(schema, ["type", "properties", "required"], "schema", problems);
    const entries = Object.entries(schema.properties);
    if (entries.length === 0 || entries.length > FORM_LIMITS.MAX_PROPERTIES) {
      problems.add("schema.properties", `must hold 1–${FORM_LIMITS.MAX_PROPERTIES} fields`);
    }
    for (const [name, value] of entries) {
      const where = `schema.properties.${name}`;
      checkPropertyName(name, value, declared, where, problems);
      const field = parseField(value, where, problems, options);
      if (field) properties[name] = field;
    }
    if (schema.required !== undefined) {
      const isList =
        Array.isArray(schema.required) &&
        schema.required.every((name) => typeof name === "string" && properties[name] !== undefined);
      if (isList) {
        required = [...new Set(schema.required as string[])];
      } else {
        problems.add("schema.required", "must list field names from schema.properties");
      }
    }
  }

  for (const text of [title, purpose, ...Object.values(properties).map((field) => field.title)]) {
    for (const placeholder of placeholdersIn(text ?? "")) {
      if (!declared.has(placeholder)) problems.add("", `{${placeholder}} isn't a declared param`);
    }
  }

  const walk: LayoutWalk = { problems, properties, placed: new Set() };
  const ui = raw.ui === undefined ? defaultUi(properties) : parseUi(raw.ui, "ui", 0, walk);
  if (raw.ui !== undefined) {
    for (const name of Object.keys(properties)) {
      if (!walk.placed.has(name)) problems.add("ui", `field "${name}" isn't placed in the layout`);
    }
  }

  const definition: FormDefinition = {
    title: title ?? "",
    purpose: purpose ?? "",
    schema: { type: "object", properties, ...(required.length > 0 && { required }) },
    ui: ui ?? defaultUi(properties),
  };
  if (submitLabel !== undefined) definition.submit_label = submitLabel;
  if (params !== undefined && Object.keys(params).length > 0) definition.params = params;
  return definition;
}

function checkPropertyName(
  name: string,
  value: unknown,
  declared: ReadonlySet<string>,
  where: string,
  problems: Problems,
): void {
  const placeholders = placeholdersIn(name);
  for (const placeholder of placeholders) {
    if (!declared.has(placeholder)) problems.add(where, `{${placeholder}} isn't a declared param`);
  }
  // Check the name as it will be once substituted, with a stand-in for each placeholder.
  const standIn = name.replace(PLACEHOLDER, "x");
  const isSecret = isPlainObject(value) && value.format === "secret";
  if (!PROPERTY_NAME_PATTERN.test(standIn)) {
    problems.add(where, `a field name must match ${String(PROPERTY_NAME_PATTERN)}`);
  } else if (isSecret && !isValidSecretName(standIn)) {
    problems.add(where, `a secret field's name must be a valid secret name`);
  }
}

function isValidSecretName(name: string): boolean {
  return name.length <= SECRET_NAME_MAX_LENGTH && SECRET_NAME_PATTERN.test(name);
}

// ── Params ────────────────────────────────────────────────────────

export type SubstituteResult =
  { ok: true; definition: FormDefinition } | { ok: false; problems: string[] };

/**
 * Fill a helper form's `{param}` placeholders, then check the result as a form with no params,
 * so the substituted names must be valid in their own right.
 */
export function substituteParams(
  template: FormDefinition,
  values: Record<string, string>,
  options: ParseOptions,
): SubstituteResult {
  const problems = new Problems();
  const declared = template.params ?? {};
  for (const name of Object.keys(declared)) {
    const value = values[name];
    if (value === undefined) {
      problems.add("params", `"${name}" (${declared[name]?.title ?? name}) is required`);
    } else if (!PARAM_VALUE_PATTERN.test(value)) {
      problems.add(
        "params",
        `"${name}" must be lower case letters, digits and underscores, up to ${FORM_LIMITS.PARAM_VALUE_MAX_CHARS} characters`,
      );
    }
  }
  for (const name of Object.keys(values)) {
    if (declared[name] === undefined)
      problems.add("params", `"${name}" isn't a param of this form`);
  }
  let result: SubstituteResult = { ok: false, problems: problems.list };
  if (problems.list.length === 0) {
    const fill = (text: string): string =>
      text.replace(PLACEHOLDER, (unusedMatch, name: string) => values[name] ?? "");
    const { params: unusedParams, ...withoutParams } = template;
    const filled = JSON.parse(
      JSON.stringify(withoutParams, (unusedKey, value: unknown) => {
        if (typeof value === "string") return fill(value);
        if (isPlainObject(value)) {
          return Object.fromEntries(
            Object.entries(value).map(([entryKey, entry]) => [fill(entryKey), entry]),
          );
        }
        return value;
      }),
    ) as unknown;
    result = parseFormDefinition(filled, options);
  }
  return result;
}

// ── Values ────────────────────────────────────────────────────────

export type SubmittedValue = string | number | boolean;

export type CheckValuesResult =
  | { ok: true; values: Record<string, SubmittedValue> }
  | { ok: false; errors: Record<string, string> };

/** Why a value doesn't fit its field, or undefined when it does. */
export function checkValue(field: FormField, value: unknown): string | undefined {
  let error: string | undefined;
  if (field.type === "boolean") {
    if (typeof value !== "boolean") error = "must be true or false";
  } else if (field.type === "integer" || field.type === "number") {
    error = checkNumber(field, value);
  } else if (typeof value !== "string") {
    error = "must be text";
  } else {
    error = checkString(field, value);
  }
  return error;
}

function checkNumber(field: FormField, value: unknown): string | undefined {
  let error: string | undefined;
  const isNumber = typeof value === "number" && Number.isFinite(value);
  if (!isNumber) {
    error = "must be a number";
  } else if (field.type === "integer" && !Number.isInteger(value)) {
    error = "must be a whole number";
  } else if (field.minimum !== undefined && value < field.minimum) {
    error = `must be at least ${field.minimum}`;
  } else if (field.maximum !== undefined && value > field.maximum) {
    error = `must be at most ${field.maximum}`;
  } else if (field.multipleOf !== undefined) {
    const steps = value / field.multipleOf;
    if (Math.abs(steps - Math.round(steps)) > MULTIPLE_OF_EPSILON) {
      error = `must be a multiple of ${field.multipleOf}`;
    }
  }
  return error;
}

function checkString(field: FormField, value: string): string | undefined {
  let error: string | undefined;
  const options = field.oneOf?.map((option) => option.const) ?? field.enum;
  const maxLength = field.maxLength ?? FORM_LIMITS.STRING_DEFAULT_MAX_LENGTH;
  if (value.length > maxLength) {
    error = `must be at most ${maxLength} characters`;
  } else if (field.minLength !== undefined && value.length < field.minLength) {
    error = `must be at least ${field.minLength} characters`;
  } else if (options !== undefined && !options.includes(value)) {
    error = "must be one of the listed choices";
  } else if (field.format !== undefined) {
    error = checkFormat(field.format, value);
  }
  if (error === undefined && field.pattern !== undefined) {
    const isMatch = compilePattern(field.pattern)?.test(value) ?? false;
    if (!isMatch) error = "isn't in the expected form";
  }
  return error;
}

function checkFormat(format: FieldFormat, value: string): string | undefined {
  let error: string | undefined;
  if (format === "uri") {
    const isWebAddress = URL.canParse(value) && ALLOWED_URL_PROTOCOLS.has(new URL(value).protocol);
    if (!isWebAddress) error = "must be a web address starting http:// or https://";
  } else if (format === "email") {
    if (!EMAIL_SHAPE.test(value)) error = "must be an email address";
  } else if (format === "phone") {
    const digits = value.replace(/\D/g, "").length;
    if (!PHONE_SHAPE.test(value) || digits < PHONE_MIN_DIGITS) error = "must be a phone number";
  } else if (format === "date") {
    const isRealDate =
      DATE_SHAPE.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
    if (!isRealDate) error = "must be a date, YYYY-MM-DD";
  } else if (hasControlCharacter(value)) {
    error = "can't contain line breaks or control characters";
  }
  return error;
}

/** True when the text holds a character below space (a line break, tab or other control). */
function hasControlCharacter(text: string): boolean {
  let hasControl = false;
  for (const character of text) {
    if (character.charCodeAt(0) < CONTROL_CHARACTER_LIMIT) {
      hasControl = true;
      break;
    }
  }
  return hasControl;
}

/**
 * Check a submission against its form: every required field present, every value valid, nothing
 * extra. Text is trimmed first (a pasted key often ends in a newline); empty text counts as absent.
 */
export function checkValues(definition: FormDefinition, raw: unknown): CheckValuesResult {
  const errors: Record<string, string> = {};
  const values: Record<string, SubmittedValue> = {};
  const submitted = isPlainObject(raw) ? raw : {};
  if (!isPlainObject(raw)) errors[""] = "values must be an object";
  const { properties } = definition.schema;
  const required = new Set(definition.schema.required ?? []);
  for (const name of Object.keys(submitted)) {
    if (properties[name] === undefined) errors[name] = "isn't a field in this form";
  }
  for (const [name, field] of Object.entries(properties)) {
    const rawValue = submitted[name];
    const value = typeof rawValue === "string" ? rawValue.trim() : rawValue;
    const isAbsent = value === undefined || value === null || value === "";
    if (isAbsent) {
      if (required.has(name)) errors[name] = "is required";
    } else {
      const error = checkValue(field, value);
      if (error === undefined) {
        values[name] = value as SubmittedValue;
      } else {
        errors[name] = error;
      }
    }
  }
  return Object.keys(errors).length === 0 ? { ok: true, values } : { ok: false, errors };
}

/**
 * Lookaround and backreferences: JavaScript runs them, but RE2 (Go's `regexp`, which the TUI
 * uses) can't, so a client skips its own check of such a pattern.
 */
const NON_PORTABLE_PATTERN_SYNTAX = /\(\?<?[=!]|\\[1-9]|\\k</;

/** The fields whose `pattern` a client using RE2 can't check as the person types. */
export function nonPortablePatternFields(definition: FormDefinition): string[] {
  return Object.entries(definition.schema.properties)
    .filter(
      ([, field]) => field.pattern !== undefined && NON_PORTABLE_PATTERN_SYNTAX.test(field.pattern),
    )
    .map(([name]) => name);
}

/** The names of a definition's secret fields. */
export function secretFieldNames(definition: FormDefinition): string[] {
  return Object.entries(definition.schema.properties)
    .filter(([, field]) => field.format === "secret")
    .map(([name]) => name);
}
