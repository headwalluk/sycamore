import { describe, expect, it } from "vitest";
import {
  FORM_LIMITS,
  checkValues,
  parseFormDefinition,
  secretFieldNames,
  substituteParams,
  type FormDefinition,
  type ParseOptions,
} from "../src/forms/definition.js";

const AGENT: ParseOptions = { source: "agent" };
const HELPER: ParseOptions = { source: "helper", helperSecrets: ["WP_USER", "WP_PASS"] };

/** A small valid ad-hoc form, to change one thing at a time. */
function siteForm(): Record<string, unknown> {
  return {
    title: "WordPress access",
    purpose: "So I can publish your blog posts.",
    schema: {
      type: "object",
      properties: {
        site_url: { type: "string", format: "uri", title: "Site address" },
        wp_app_password: { type: "string", format: "secret", title: "Application password" },
        posts_per_week: { type: "integer", title: "Posts per week", minimum: 1, maximum: 14 },
      },
      required: ["site_url", "wp_app_password"],
    },
  };
}

function parsed(raw: unknown, options: ParseOptions = AGENT): FormDefinition {
  const result = parseFormDefinition(raw, options);
  if (!result.ok) throw new Error(`expected a valid form: ${result.problems.join("; ")}`);
  return result.definition;
}

function problemsOf(raw: unknown, options: ParseOptions = AGENT): string[] {
  const result = parseFormDefinition(raw, options);
  return result.ok ? [] : result.problems;
}

/** The WordPress credentials form a helper would ship. */
function credentialsTemplate(): Record<string, unknown> {
  return {
    title: "WordPress access for {site}",
    purpose: "An Application Password lets me publish without your login password.",
    params: { site: { title: "Site", description: "Short name used in the secret names." } },
    schema: {
      type: "object",
      properties: {
        "{site}_wp_user": {
          type: "string",
          format: "secret",
          title: "Application user name",
          "x-sycamore-env": "WP_USER",
        },
        "{site}_wp_app_password": {
          type: "string",
          format: "secret",
          title: "Application password",
          "x-sycamore-env": "WP_PASS",
        },
      },
      required: ["{site}_wp_user", "{site}_wp_app_password"],
    },
  };
}

describe("parseFormDefinition", () => {
  it("accepts a valid form and lays every field out in order when there's no ui", () => {
    const definition = parsed(siteForm());

    expect(definition.ui).toEqual({
      type: "VerticalLayout",
      elements: [
        { type: "Control", scope: "#/properties/site_url" },
        { type: "Control", scope: "#/properties/wp_app_password" },
        { type: "Control", scope: "#/properties/posts_per_week" },
      ],
    });
    expect(definition.schema.properties.site_url?.maxLength).toBe(
      FORM_LIMITS.STRING_DEFAULT_MAX_LENGTH,
    );
    expect(secretFieldNames(definition)).toEqual(["wp_app_password"]);
  });

  it("reports every problem at once, each naming where it is", () => {
    const raw = siteForm();
    raw.colour = "green";
    raw.title = "";
    const schema = raw.schema as { properties: Record<string, Record<string, unknown>> };
    if (schema.properties.site_url) schema.properties.site_url.format = "hostname";
    if (schema.properties.posts_per_week) schema.properties.posts_per_week.$ref = "#/x";

    const problems = problemsOf(raw);

    expect(problems).toContain(`"colour" isn't allowed here`);
    expect(problems).toContain(`"title" must be a non-empty string`);
    expect(
      problems.some((problem) => problem.startsWith('schema.properties.site_url: "format"')),
    ).toBe(true);
    expect(problems).toContain(`schema.properties.posts_per_week: "$ref" isn't allowed here`);
  });

  it("refuses nested objects, too many fields and an oversized definition", () => {
    const nested = siteForm();
    (nested.schema as { properties: Record<string, unknown> }).properties.address = {
      type: "object",
      title: "Address",
    };
    const crowded = siteForm();
    const properties: Record<string, unknown> = {};
    for (let index = 0; index <= FORM_LIMITS.MAX_PROPERTIES; index++) {
      properties[`field_${index}`] = { type: "boolean", title: `Field ${index}` };
    }
    (crowded.schema as { properties: unknown; required?: unknown }).properties = properties;
    delete (crowded.schema as { required?: unknown }).required;
    const huge = siteForm();
    huge.purpose = "x".repeat(FORM_LIMITS.MAX_DEFINITION_BYTES);

    expect(problemsOf(nested).some((problem) => problem.includes('"type" must be one of'))).toBe(
      true,
    );
    expect(problemsOf(crowded)).toContain(
      `schema.properties: must hold 1–${FORM_LIMITS.MAX_PROPERTIES} fields`,
    );
    expect(problemsOf(huge)[0]).toMatch(/bytes; the limit is/);
  });

  it("allows a pattern only in a helper's forms, and refuses one that doesn't compile", () => {
    const withPattern = siteForm();
    const schema = withPattern.schema as { properties: Record<string, Record<string, unknown>> };
    if (schema.properties.site_url) schema.properties.site_url.pattern = "https://.*";
    const badPattern = structuredClone(withPattern);
    const badSchema = badPattern.schema as { properties: Record<string, Record<string, unknown>> };
    if (badSchema.properties.site_url) badSchema.properties.site_url.pattern = "(unclosed";

    expect(problemsOf(withPattern)).toContain(
      `schema.properties.site_url: "pattern" is only allowed in a helper's forms`,
    );
    expect(problemsOf(withPattern, HELPER)).toEqual([]);
    expect(problemsOf(badPattern, HELPER)).toContain(
      `schema.properties.site_url: "pattern" isn't a valid regular expression`,
    );
  });

  it("requires a secret field's name to be a valid secret name, and refuses a default on it", () => {
    const raw = siteForm();
    const properties = (raw.schema as { properties: Record<string, unknown> }).properties;
    properties.wp_app_password = {
      type: "string",
      format: "secret",
      title: "Application password",
      default: "hunter2-hunter2",
    };
    properties["Bad Name"] = { type: "string", title: "Bad" };

    const problems = problemsOf(raw);

    expect(problems).toContain(
      `schema.properties.wp_app_password: a "secret" field can't have a default`,
    );
    expect(
      problems.some((problem) => problem.startsWith("schema.properties.Bad Name: a field name")),
    ).toBe(true);
  });

  it("checks a default against its own field", () => {
    const raw = siteForm();
    const properties = (raw.schema as { properties: Record<string, Record<string, unknown>> })
      .properties;
    if (properties.posts_per_week) properties.posts_per_week.default = 40;

    expect(problemsOf(raw)).toContain(
      `schema.properties.posts_per_week: "default" must be at most 14`,
    );
  });

  it("accepts labelled choices and refuses a choice list that's malformed", () => {
    const raw = siteForm();
    const properties = (raw.schema as { properties: Record<string, unknown> }).properties;
    properties.tone = {
      type: "string",
      title: "Tone",
      oneOf: [
        { const: "plain", title: "Plain" },
        { const: "warm", title: "Warm" },
      ],
    };
    properties.size = { type: "string", title: "Size", enum: [] };

    expect(problemsOf(raw)).toEqual([
      `schema.properties.size: "enum" must be 1–${FORM_LIMITS.ENUM_MAX_OPTIONS} strings of up to ${FORM_LIMITS.ENUM_OPTION_MAX_CHARS} characters`,
    ]);
  });
});

describe("parseFormDefinition: layout", () => {
  it("accepts a stepper of categories with groups and rows inside", () => {
    const raw = siteForm();
    raw.ui = {
      type: "Categorization",
      options: { variant: "stepper" },
      elements: [
        {
          type: "Category",
          label: "Site",
          elements: [{ type: "Control", scope: "#/properties/site_url" }],
        },
        {
          type: "Category",
          label: "Login",
          elements: [
            {
              type: "Group",
              label: "Application password",
              elements: [
                {
                  type: "HorizontalLayout",
                  elements: [
                    { type: "Control", scope: "#/properties/wp_app_password" },
                    { type: "Control", scope: "#/properties/posts_per_week" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    expect(problemsOf(raw)).toEqual([]);
  });

  it("refuses a field placed twice, a field not placed, and a scope that points nowhere", () => {
    const raw = siteForm();
    raw.ui = {
      type: "VerticalLayout",
      elements: [
        { type: "Control", scope: "#/properties/site_url" },
        { type: "Control", scope: "#/properties/site_url" },
        { type: "Control", scope: "#/properties/nothing" },
      ],
    };

    const problems = problemsOf(raw);

    expect(problems).toContain(`ui.elements[1]: field "site_url" is placed more than once`);
    expect(problems).toContain(`ui.elements[2]: "scope" must be "#/properties/<a field name>"`);
    expect(problems).toContain(`ui: field "wp_app_password" isn't placed in the layout`);
    expect(problems).toContain(`ui: field "posts_per_week" isn't placed in the layout`);
  });

  it("refuses a Categorization below the top, a stray Category, and a layout nested too deep", () => {
    const control = { type: "Control", scope: "#/properties/site_url" };
    let deep: Record<string, unknown> = { type: "VerticalLayout", elements: [control] };
    for (let level = 0; level < FORM_LIMITS.MAX_UI_DEPTH + 1; level++) {
      deep = { type: "VerticalLayout", elements: [deep] };
    }
    const cases = [
      {
        type: "VerticalLayout",
        elements: [
          {
            type: "Categorization",
            elements: [{ type: "Category", label: "A", elements: [control] }],
          },
        ],
      },
      { type: "VerticalLayout", elements: [{ type: "Category", label: "A", elements: [control] }] },
      deep,
    ];
    const expected = [
      "a Categorization can only be the top of the layout",
      "a Category can only be inside a Categorization",
      `layout is nested more than ${FORM_LIMITS.MAX_UI_DEPTH} deep`,
    ];

    for (const [index, ui] of cases.entries()) {
      const raw = siteForm();
      raw.ui = ui;
      expect(problemsOf(raw).some((problem) => problem.endsWith(expected[index] ?? ""))).toBe(true);
    }
  });

  it("allows a textarea only on a text field", () => {
    const raw = siteForm();
    raw.ui = {
      type: "VerticalLayout",
      elements: [
        { type: "Control", scope: "#/properties/site_url", options: { multi: true } },
        { type: "Control", scope: "#/properties/wp_app_password" },
        { type: "Control", scope: "#/properties/posts_per_week", options: { multi: true } },
      ],
    };

    expect(problemsOf(raw)).toEqual([`ui.elements[2]: "multi" is only for text fields`]);
  });
});

describe("helper forms and params", () => {
  it("accepts a helper form with declared params and env names from the helper", () => {
    expect(problemsOf(credentialsTemplate(), HELPER)).toEqual([]);
  });

  it("refuses params, placeholders and x-sycamore-env in an agent's form", () => {
    const problems = problemsOf(credentialsTemplate(), AGENT);

    expect(problems).toContain("params: only a helper's forms take params");
    expect(problems.some((problem) => problem.endsWith("{site} isn't a declared param"))).toBe(
      true,
    );
    expect(
      problems.some((problem) =>
        problem.endsWith(`"x-sycamore-env" is only allowed in a helper's forms`),
      ),
    ).toBe(true);
  });

  it("refuses an env name the helper doesn't declare", () => {
    const options: ParseOptions = { source: "helper", helperSecrets: ["WP_USER"] };

    expect(problemsOf(credentialsTemplate(), options)).toContain(
      `schema.properties.{site}_wp_app_password: "x-sycamore-env" WP_PASS isn't in the helper's "secrets" list`,
    );
  });

  it("fills placeholders in names, titles, required and the layout", () => {
    const template = parsed(credentialsTemplate(), HELPER);

    const result = substituteParams(template, { site: "activehands" }, HELPER);

    if (!result.ok) throw new Error(result.problems.join("; "));
    expect(result.definition.title).toBe("WordPress access for activehands");
    expect(Object.keys(result.definition.schema.properties)).toEqual([
      "activehands_wp_user",
      "activehands_wp_app_password",
    ]);
    expect(result.definition.schema.required).toEqual([
      "activehands_wp_user",
      "activehands_wp_app_password",
    ]);
    expect(result.definition.params).toBeUndefined();
    expect(result.definition.ui).toEqual({
      type: "VerticalLayout",
      elements: [
        { type: "Control", scope: "#/properties/activehands_wp_user" },
        { type: "Control", scope: "#/properties/activehands_wp_app_password" },
      ],
    });
    expect(result.definition.schema.properties.activehands_wp_user?.["x-sycamore-env"]).toBe(
      "WP_USER",
    );
  });

  it("refuses a missing param, an unknown one and a value that can't be part of a secret name", () => {
    const template = parsed(credentialsTemplate(), HELPER);

    const missing = substituteParams(template, {}, HELPER);
    const unknown = substituteParams(template, { site: "activehands", account: "two" }, HELPER);
    const unsafe = substituteParams(template, { site: "../etc" }, HELPER);

    expect(missing.ok ? [] : missing.problems).toEqual([`params: "site" (Site) is required`]);
    expect(unknown.ok ? [] : unknown.problems).toEqual([
      `params: "account" isn't a param of this form`,
    ]);
    expect(unsafe.ok).toBe(false);
  });
});

describe("checkValues", () => {
  const definition = (): FormDefinition => {
    const raw = siteForm();
    const properties = (raw.schema as { properties: Record<string, unknown> }).properties;
    properties.contact_email = { type: "string", format: "email", title: "Email" };
    properties.phone = { type: "string", format: "phone", title: "Phone" };
    properties.start_date = { type: "string", format: "date", title: "Start" };
    properties.rate = { type: "number", title: "Rate", multipleOf: 0.01 };
    properties.agree = { type: "boolean", title: "Agree" };
    properties.tone = { type: "string", title: "Tone", enum: ["plain", "warm"] };
    return parsed(raw);
  };

  it("accepts good values and trims text, including a pasted secret's newline", () => {
    const result = checkValues(definition(), {
      site_url: " https://example.com ",
      wp_app_password: "abcd efgh ijkl\n",
      posts_per_week: 3,
      contact_email: "sam@example.com",
      phone: "+44 (0)1234 567890",
      start_date: "2026-12-01",
      rate: 0.3,
      agree: true,
      tone: "warm",
    });

    expect(result).toEqual({
      ok: true,
      values: {
        site_url: "https://example.com",
        wp_app_password: "abcd efgh ijkl",
        posts_per_week: 3,
        contact_email: "sam@example.com",
        phone: "+44 (0)1234 567890",
        start_date: "2026-12-01",
        rate: 0.3,
        agree: true,
        tone: "warm",
      },
    });
  });

  it("reports each bad, missing or extra value against its field", () => {
    const result = checkValues(definition(), {
      site_url: "ftp://example.com",
      wp_app_password: "   ",
      posts_per_week: 2.5,
      contact_email: "not an email",
      phone: "12",
      start_date: "2026-02-30",
      rate: 0.333,
      agree: "yes",
      tone: "loud",
      extra: 1,
    });

    expect(result).toEqual({
      ok: false,
      errors: {
        site_url: "must be a web address starting http:// or https://",
        wp_app_password: "is required",
        posts_per_week: "must be a whole number",
        contact_email: "must be an email address",
        phone: "must be a phone number",
        start_date: "must be a date, YYYY-MM-DD",
        rate: "must be a multiple of 0.01",
        agree: "must be true or false",
        tone: "must be one of the listed choices",
        extra: "isn't a field in this form",
      },
    });
  });

  it("refuses a line break inside a secret", () => {
    const result = checkValues(definition(), {
      site_url: "https://example.com",
      wp_app_password: "first\nsecond",
    });

    expect(result.ok ? undefined : result.errors.wp_app_password).toBe(
      "can't contain line breaks or control characters",
    );
  });

  it("applies a helper form's pattern to what's typed", () => {
    const raw = siteForm();
    const properties = (raw.schema as { properties: Record<string, Record<string, unknown>> })
      .properties;
    if (properties.site_url) properties.site_url.pattern = "https://[a-z.]+";
    const helperForm = parsed(raw, HELPER);

    const result = checkValues(helperForm, {
      site_url: "https://Example.com",
      wp_app_password: "secret-value",
    });

    expect(result.ok ? undefined : result.errors.site_url).toBe("isn't in the expected form");
  });
});
