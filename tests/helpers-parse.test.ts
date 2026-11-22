import { describe, it, expect } from "vitest";
import { parseHelperMetadata } from "../src/helpers/parse.js";

const DIR = "/home/coop/helpers/sample";

function call(raw: string) {
  return parseHelperMetadata({
    slug: "sample",
    dirPath: DIR,
    metadataFile: "README.md",
    raw,
  });
}

describe("parseHelperMetadata", () => {
  it("succeeds with only description", () => {
    const result = call(`---
description: Do a thing
---

body content`);
    expect(result.kind).toBe("success");
    if (result.kind !== "success") throw new Error("unreachable");
    expect(result.helper.description).toBe("Do a thing");
    expect(result.helper.name).toBe("sample"); // defaults to slug
    expect(result.helper.version).toBe("0.0.0"); // default
    expect(result.helper.bodyMarkdown).toBe("body content");
    expect(result.helper.metadataPath).toBe(`${DIR}/README.md`);
  });

  it("uses frontmatter name when provided", () => {
    const result = call(`---
description: X
name: Friendly Name
---
`);
    if (result.kind !== "success") throw new Error("unreachable");
    expect(result.helper.name).toBe("Friendly Name");
  });

  it("fails when description is missing", () => {
    const result = call(`---
name: only-a-name
---
`);
    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") throw new Error("unreachable");
    expect(result.reason).toBe("missing-required-fields");
  });

  it("fails when description is the wrong type", () => {
    const result = call(`---
description: 42
---
`);
    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") throw new Error("unreachable");
    expect(result.reason).toBe("missing-required-fields");
  });

  it("fails when description is empty string", () => {
    const result = call(`---
description: ""
---
`);
    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") throw new Error("unreachable");
    expect(result.reason).toBe("missing-required-fields");
  });

  it("fails on malformed YAML", () => {
    const result = call(`---
description: "unterminated
---
`);
    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") throw new Error("unreachable");
    expect(result.reason).toBe("yaml-parse-error");
  });

  it("fails when inputs is not a string", () => {
    const result = call(`---
description: X
inputs: [1, 2, 3]
---
`);
    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") throw new Error("unreachable");
    expect(result.reason).toBe("invalid-field-types");
  });

  it("accepts all optional fields when well-typed", () => {
    const result = call(`---
description: Does stuff
name: stuff-doer
inputs: --foo BAR [--flag]
outputs: path to output file on stdout
secrets:
  - MY_TOKEN
  - OTHER_SECRET
version: "1.2.3"
---
full body
`);
    if (result.kind !== "success") throw new Error("unreachable");
    expect(result.helper.inputs).toBe("--foo BAR [--flag]");
    expect(result.helper.outputs).toBe("path to output file on stdout");
    expect(result.helper.secrets).toEqual(["MY_TOKEN", "OTHER_SECRET"]);
    expect(result.helper.version).toBe("1.2.3");
    expect(result.helper.bodyMarkdown).toBe("full body");
  });

  it("rejects non-string entries in secrets array", () => {
    const result = call(`---
description: X
secrets:
  - VALID_TOKEN
  - 42
---
`);
    expect(result.kind).toBe("failure");
    if (result.kind !== "failure") throw new Error("unreachable");
    expect(result.reason).toBe("invalid-field-types");
  });

  it("ignores unknown fields silently", () => {
    const result = call(`---
description: X
flibble: true
wompus: 42
---
`);
    expect(result.kind).toBe("success");
  });

  it("trims description whitespace", () => {
    const result = call(`---
description: "   padded   "
---
`);
    if (result.kind !== "success") throw new Error("unreachable");
    expect(result.helper.description).toBe("padded");
  });

  // ── Unknown fields aggregation (M31.1+) ──────────────────────────

  it("returns an empty unknownFields array when only known keys are present", () => {
    const result = call(`---
description: clean
name: friendly
version: "1.0.0"
---
`);
    if (result.kind !== "success") throw new Error("unreachable");
    expect(result.unknownFields).toEqual([]);
  });

  it("captures unknown frontmatter keys without rejecting the helper", () => {
    const result = call(`---
description: A skill from a community repo
intent: A longer prose explanation
type: interactive
theme: discovery-research
best_for:
  - "Designing customer interviews"
estimated_time: "15-20 min"
---
`);
    if (result.kind !== "success") throw new Error("unreachable");
    expect(result.helper.description).toBe("A skill from a community repo");
    // Each unrecognised top-level key shows up exactly once.
    expect(result.unknownFields.sort()).toEqual([
      "best_for",
      "estimated_time",
      "intent",
      "theme",
      "type",
    ]);
  });
});
