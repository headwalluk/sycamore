import { describe, it, expect } from "vitest";
import { renderAuthoringGuideBlock, renderAvailableHelpersBlock } from "../src/helpers/render.js";
import type { Helper } from "../src/helpers/types.js";

function makeHelper(
  slug: string,
  description: string,
  name?: string,
  extra?: Partial<Pick<Helper, "inputs" | "outputs" | "secrets">>,
): Helper {
  return {
    slug,
    name: name ?? slug,
    description,
    dirPath: `/home/coop/helpers/${slug}`,
    metadataFile: "README.md",
    metadataPath: `/home/coop/helpers/${slug}/README.md`,
    version: "0.0.0",
    bodyMarkdown: "",
    ...extra,
  };
}

describe("renderAuthoringGuideBlock", () => {
  it("returns a system block with cacheControl ephemeral", () => {
    const block = renderAuthoringGuideBlock();
    expect(block.cacheControl).toBe("ephemeral");
    expect(block.text.length).toBeGreaterThan(0);
  });

  it("mentions the helpers directory convention", () => {
    const block = renderAuthoringGuideBlock();
    expect(block.text).toContain("~/helpers/");
  });

  it("mentions both README.md and SKILL.md", () => {
    const block = renderAuthoringGuideBlock();
    expect(block.text).toContain("README.md");
    expect(block.text).toContain("SKILL.md");
  });

  it("mentions that only description is required", () => {
    const block = renderAuthoringGuideBlock();
    expect(block.text.toLowerCase()).toContain("description");
    expect(block.text.toLowerCase()).toContain("required");
  });

  it("points at the bundled helper runbook for the helper standard", () => {
    const block = renderAuthoringGuideBlock();
    expect(block.text).toContain("`helper-runbook.md`");
    expect(block.text).not.toContain("docs/helpers.md");
  });

  it("prefers a coding agent over writing code itself", () => {
    const block = renderAuthoringGuideBlock();
    expect(block.text).toContain("the preferred route is a proper coding agent");
    expect(block.text).toContain("the `coding` helper, for example");
  });

  it("keeps new work in a work folder until the operator approves it", () => {
    const block = renderAuthoringGuideBlock();
    expect(block.text).toContain("never straight into `~/helpers/`");
    expect(block.text).toContain("only once your operator has approved it");
  });

  it("is idempotent (deterministic output)", () => {
    const a = renderAuthoringGuideBlock();
    const b = renderAuthoringGuideBlock();
    expect(a).toEqual(b);
  });
});

describe("renderAvailableHelpersBlock", () => {
  it("returns null when zero helpers exist", () => {
    expect(renderAvailableHelpersBlock([])).toBeNull();
  });

  it("emits one line per helper, by slug + description", () => {
    const block = renderAvailableHelpersBlock([
      makeHelper("webcam-photo", "Take a webcam photo with retry"),
      makeHelper("password-gen", "Generate a random password"),
    ]);
    expect(block).not.toBeNull();
    if (!block) throw new Error("unreachable");

    expect(block.text).toContain("- `webcam-photo` — Take a webcam photo with retry");
    expect(block.text).toContain("- `password-gen` — Generate a random password");
  });

  it("uses the slug (not the frontmatter name) in the system prompt index", () => {
    const block = renderAvailableHelpersBlock([
      makeHelper("webcam-photo", "Capture", "Friendly Display Name"),
    ]);
    if (!block) throw new Error("unreachable");
    // The slug is the agent-facing identifier — it's what appears in backticks.
    expect(block.text).toContain("`webcam-photo`");
    expect(block.text).not.toContain("`Friendly Display Name`");
  });

  it("marks the block cacheable (ephemeral)", () => {
    const block = renderAvailableHelpersBlock([makeHelper("a", "A helper")]);
    if (!block) throw new Error("unreachable");
    expect(block.cacheControl).toBe("ephemeral");
  });

  it("includes a header that points to README for detail", () => {
    const block = renderAvailableHelpersBlock([makeHelper("a", "A")]);
    if (!block) throw new Error("unreachable");
    expect(block.text).toContain("## Available helpers");
    expect(block.text).toContain("file_read");
  });

  it("surfaces a helper's expected secrets on its metadata line", () => {
    const block = renderAvailableHelpersBlock([
      makeHelper("weather", "Get the current weather", undefined, {
        secrets: ["GOOGLE_API_KEY"],
      }),
    ]);
    if (!block) throw new Error("unreachable");
    expect(block.text).toContain("- `weather` — Get the current weather");
    expect(block.text).toContain("secrets: GOOGLE_API_KEY");
  });

  it("joins multiple secrets with commas", () => {
    const block = renderAvailableHelpersBlock([
      makeHelper("multi", "Two secrets", undefined, {
        secrets: ["KEY_A", "KEY_B"],
      }),
    ]);
    if (!block) throw new Error("unreachable");
    expect(block.text).toContain("secrets: KEY_A, KEY_B");
  });

  it("includes inputs and outputs hints when present", () => {
    const block = renderAvailableHelpersBlock([
      makeHelper("weather", "Get the current weather", undefined, {
        inputs: "<city or lat,lon>",
        outputs: "JSON",
      }),
    ]);
    if (!block) throw new Error("unreachable");
    expect(block.text).toContain("inputs: <city or lat,lon>");
    expect(block.text).toContain("outputs: JSON");
  });

  it("emits no metadata line when a helper declares none", () => {
    const block = renderAvailableHelpersBlock([makeHelper("plain", "No extra metadata")]);
    if (!block) throw new Error("unreachable");
    // The whole block is just the header plus the single primary line —
    // no indented continuation line follows the description.
    expect(block.text).toContain("- `plain` — No extra metadata");
    expect(block.text).not.toContain("\n  ");
  });

  it("explains in the header that secrets must be injected via shell_exec", () => {
    const block = renderAvailableHelpersBlock([makeHelper("a", "A")]);
    if (!block) throw new Error("unreachable");
    expect(block.text).toContain("shell_exec");
    expect(block.text.toLowerCase()).toContain("secrets");
  });
});
