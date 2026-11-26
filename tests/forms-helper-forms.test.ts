import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkHelperForms,
  loadHelperForm,
  setupCommand,
  summariseHelperForms,
} from "../src/forms/helper-forms.js";
import { renderAvailableHelpersBlock, tryResolveHelper } from "../src/helpers/index.js";
import { resetDefaultHelperScanCacheForTests } from "../src/helpers/cache.js";
import { validateHelper } from "../src/cli/commands/helpers.js";
import { helperFormResults } from "../src/doctor/checks/helpers.js";

const README = `---
name: wordpress-content
description: Publish posts to WordPress
version: 1.0.0
secrets:
  - WP_USER
  - WP_PASS
---

# wordpress-content
`;

const CREDENTIALS = {
  title: "WordPress access for {site}",
  purpose: "An Application Password lets me publish without your login password.",
  params: { site: { title: "Site" } },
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

describe("helper forms", () => {
  let root: string;
  let helperDir: string;

  beforeEach(() => {
    resetDefaultHelperScanCacheForTests();
    root = mkdtempSync(join(tmpdir(), "sycamore-helper-forms-"));
    helperDir = join(root, "wordpress-content");
    mkdirSync(join(helperDir, "forms"), { recursive: true });
    writeFileSync(join(helperDir, "README.md"), README);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeForm(name: string, body: unknown): void {
    writeFileSync(
      join(helperDir, "forms", `${name}.json`),
      typeof body === "string" ? body : JSON.stringify(body),
    );
  }

  it("checks every form file, valid or not, and ignores other files", async () => {
    writeForm("credentials", CREDENTIALS);
    writeForm("broken", "{ not json");
    writeForm("Bad_Name", CREDENTIALS);
    writeFileSync(join(helperDir, "forms", "notes.txt"), "not a form");

    const checks = await checkHelperForms(helperDir, ["WP_USER", "WP_PASS"]);

    expect(checks.map((check) => [check.name, check.ok])).toEqual([
      ["Bad_Name", false],
      ["broken", false],
      ["credentials", true],
    ]);
  });

  it("finds no forms in a helper without a forms folder", async () => {
    rmSync(join(helperDir, "forms"), { recursive: true });

    expect(await checkHelperForms(helperDir, [])).toEqual([]);
  });

  it("checks env names against the helper's own secrets list", async () => {
    writeForm("credentials", CREDENTIALS);

    const [check] = await checkHelperForms(helperDir, ["WP_USER"]);

    expect(check?.ok).toBe(false);
  });

  it("loads a helper's only form without a name, and names the choices when there are several", async () => {
    writeForm("credentials", CREDENTIALS);
    const only = await loadHelperForm(
      helperDir,
      "wordpress-content",
      ["WP_USER", "WP_PASS"],
      undefined,
    );
    writeForm("second", { ...CREDENTIALS, title: "Another for {site}" });

    const several = await loadHelperForm(
      helperDir,
      "wordpress-content",
      ["WP_USER", "WP_PASS"],
      undefined,
    );
    const unknown = await loadHelperForm(
      helperDir,
      "wordpress-content",
      ["WP_USER", "WP_PASS"],
      "nope",
    );

    expect(only.ok).toBe(true);
    expect(several).toEqual({
      ok: false,
      problem: "The wordpress-content helper has several forms; name one: credentials, second.",
    });
    expect(unknown).toEqual({
      ok: false,
      problem: 'The wordpress-content helper has no form "nope". Its forms: credentials, second.',
    });
  });

  it("refuses to load an invalid form, pointing at helpers validate", async () => {
    writeForm("credentials", { ...CREDENTIALS, colour: "green" });

    const result = await loadHelperForm(
      helperDir,
      "wordpress-content",
      ["WP_USER", "WP_PASS"],
      "credentials",
    );

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.problem).toContain(
      "sycamore helpers validate wordpress-content",
    );
  });

  it("puts the valid forms and their params on the helper and in the agent's helper list", async () => {
    writeForm("credentials", CREDENTIALS);
    writeForm("broken", "{ not json");

    const outcome = await tryResolveHelper("wordpress-content", helperDir);

    if (outcome.kind !== "ok") throw new Error("expected the helper to resolve");
    expect(outcome.helper.forms).toEqual([{ name: "credentials", params: ["site"] }]);
    const block = renderAvailableHelpersBlock([outcome.helper]);
    expect(block?.text).toContain("forms: credentials (params: site)");
  });

  it("writes the /setup line, naming the form only when the helper has several", () => {
    const form = { name: "credentials", params: ["site"] };

    expect(setupCommand("wordpress-content", form, true)).toBe(
      "/setup wordpress-content site=<site>",
    );
    expect(setupCommand("wordpress-content", form, false)).toBe(
      "/setup wordpress-content credentials site=<site>",
    );
  });

  it("reports each form in helpers validate, with the /setup line for a valid one", async () => {
    writeForm("credentials", CREDENTIALS);
    writeForm("broken", "{ not json");

    const report = await validateHelper("wordpress-content", root);

    const messages = report.checks.map((check) => `${check.status} ${check.message}`);
    expect(messages).toContain(
      'pass form "credentials" is valid; open it with: /setup wordpress-content site=<site>',
    );
    expect(
      messages.some((message) =>
        message.startsWith('fail form "broken" isn\'t valid: not valid JSON'),
      ),
    ).toBe(true);
    expect(report.ok).toBe(false);
  });

  it("has doctor warn about an invalid form and stay quiet about a valid one", async () => {
    writeForm("credentials", CREDENTIALS);
    writeForm("broken", "{ not json");

    const results = await helperFormResults(root);

    expect(results).toHaveLength(1);
    expect(results[0]?.message).toMatch(/^wordpress-content's "broken" form isn't valid/);
  });

  it("summarises only the valid forms", async () => {
    writeForm("credentials", CREDENTIALS);
    writeForm("broken", "{ not json");

    expect(await summariseHelperForms(helperDir, ["WP_USER", "WP_PASS"])).toEqual([
      { name: "credentials", params: ["site"] },
    ]);
  });
});
