import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDirectories } from "../src/directories.js";
import { createDirectoriesTool } from "../src/tools/directories.js";

const CTX = { env: "development", flow: "conversation" } as const;

describe("directories tool", () => {
  it("reports every well-known directory with an absolute path and existence flag", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirs-tool-"));
    const dirs = resolveDirectories({}, home);
    const tool = createDirectoriesTool(dirs);

    const result = await tool.handler({}, CTX);

    expect(result.success).toBe(true);
    const names = result.content.directories.map((d) => d.name);
    // The user dirs the operator cares about are all present.
    expect(names).toEqual(
      expect.arrayContaining(["home", "projects", "documents", "memory", "data"]),
    );
    for (const entry of result.content.directories) {
      expect(entry.path.startsWith("/"), `${entry.name} should be absolute`).toBe(true);
      expect(entry.path).not.toContain("~");
    }
  });

  it("reflects on-disk existence (home exists; an uncreated user dir does not)", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirs-tool-"));
    const dirs = resolveDirectories({}, home);

    const result = await createDirectoriesTool(dirs).handler({}, CTX);

    const homeEntry = result.content.directories.find((d) => d.name === "home");
    const projectsEntry = result.content.directories.find((d) => d.name === "projects");
    expect(homeEntry?.exists).toBe(true); // mkdtemp created it
    expect(projectsEntry?.path).toBe(`${home}/Projects`);
    expect(projectsEntry?.exists).toBe(false); // never created
  });

  it("flags an operator-overridden directory as non-default", async () => {
    const home = mkdtempSync(join(tmpdir(), "dirs-tool-"));
    const dirs = resolveDirectories({ projects: "/srv/work" }, home);

    const result = await createDirectoriesTool(dirs).handler({}, CTX);

    const projects = result.content.directories.find((d) => d.name === "projects");
    expect(projects?.path).toBe("/srv/work");
    expect(projects?.is_default).toBe(false);

    const documents = result.content.directories.find((d) => d.name === "documents");
    expect(documents?.is_default).toBe(true); // untouched → default
  });
});
