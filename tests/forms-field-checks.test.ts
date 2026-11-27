import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkValues,
  nonPortablePatternFields,
  parseFormDefinition,
  type FormDefinition,
} from "../src/forms/definition.js";

/** The shared cases clients run too: docs/sycamore-protocol/form-field-checks.json. */
interface FieldCheckCase {
  name: string;
  field: Record<string, unknown>;
  required: boolean;
  value?: unknown;
  error: string | null;
}

interface FieldCheckFile {
  field_name: string;
  cases: FieldCheckCase[];
}

const CASES_FILE = new URL("../docs/sycamore-protocol/form-field-checks.json", import.meta.url);
const shared = JSON.parse(readFileSync(CASES_FILE, "utf-8")) as FieldCheckFile;

/** A one-field helper form (so patterns are allowed), checked against the profile first. */
function oneFieldForm(testCase: FieldCheckCase): FormDefinition {
  const parsed = parseFormDefinition(
    {
      title: "Field check",
      purpose: "A shared test case.",
      schema: {
        type: "object",
        properties: { [shared.field_name]: testCase.field },
        ...(testCase.required && { required: [shared.field_name] }),
      },
    },
    { source: "helper", helperSecrets: [] },
  );
  if (!parsed.ok) throw new Error(`case "${testCase.name}": ${parsed.problems.join("; ")}`);
  return parsed.definition;
}

describe("the shared form field checks", () => {
  it.each(shared.cases.map((testCase) => [testCase.name, testCase] as const))(
    "%s",
    (unusedName, testCase) => {
      const values = "value" in testCase ? { [shared.field_name]: testCase.value } : {};
      const checked = checkValues(oneFieldForm(testCase), values);
      const error = checked.ok ? null : (checked.errors[shared.field_name] ?? null);
      expect(error).toBe(testCase.error);
    },
  );
});

describe("nonPortablePatternFields", () => {
  it("names fields whose pattern uses lookaround or a backreference, and no others", () => {
    const parsed = parseFormDefinition(
      {
        title: "Patterns",
        purpose: "Portability.",
        schema: {
          type: "object",
          properties: {
            plain: { type: "string", title: "Plain", pattern: "[A-Z]{3}-[0-9]{4}" },
            lookahead: { type: "string", title: "Lookahead", pattern: "(?=.*[0-9]).{8,}" },
            lookbehind: { type: "string", title: "Lookbehind", pattern: "(?<!x)y+" },
            backref: { type: "string", title: "Backreference", pattern: "(a)\\1" },
            named: { type: "string", title: "Named group", pattern: "(?<word>a)b" },
          },
        },
      },
      { source: "helper", helperSecrets: [] },
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(nonPortablePatternFields(parsed.definition).sort()).toEqual(
        ["backref", "lookahead", "lookbehind"].sort(),
      );
    }
  });
});
