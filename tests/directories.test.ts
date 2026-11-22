import { describe, it, expect } from "vitest";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { expandPath, resolveDirectories, applyLegacyProjectsAlias } from "../src/directories.js";

const HOME = resolve(homedir());

describe("expandPath", () => {
  it('expands bare "~" to the home directory', () => {
    expect(expandPath("~", HOME)).toBe(HOME);
  });

  it("expands ~/subdir to an absolute path under home", () => {
    expect(expandPath("~/helpers", HOME)).toBe(`${HOME}/helpers`);
  });

  it("expands ~/nested/path correctly", () => {
    expect(expandPath("~/.sycamore/handlers", HOME)).toBe(`${HOME}/.sycamore/handlers`);
  });

  it("resolves a relative path to absolute (no tilde)", () => {
    const result = expandPath("./var", HOME);
    expect(result).toBe(resolve("./var"));
    expect(result).not.toContain("~");
  });

  it("leaves an already-absolute path unchanged", () => {
    expect(expandPath("/opt/sycamore/data", HOME)).toBe("/opt/sycamore/data");
  });

  it("never returns a path containing a tilde", () => {
    const paths = ["~", "~/foo", "~/a/b/c", "./var", "/abs/path"];
    for (const p of paths) {
      expect(expandPath(p, HOME)).not.toContain("~");
    }
  });
});

describe("resolveDirectories", () => {
  it("returns all expected keys", () => {
    const dirs = resolveDirectories();
    const expected = [
      "home",
      "sycamore",
      "handlers",
      "memory",
      "data",
      "helpers",
      "addressBook",
      "docs",
      "projects",
      "documents",
      "downloads",
      "pictures",
      "music",
      "videos",
    ];
    expect(Object.keys(dirs).sort()).toEqual(expected.sort());
  });

  it("resolves home to the real home directory (absolute, no tilde)", () => {
    const dirs = resolveDirectories();
    expect(dirs.home).toBe(HOME);
    expect(dirs.home.startsWith("/")).toBe(true);
  });

  it("resolves sycamore-specific paths under ~/.sycamore by default", () => {
    const dirs = resolveDirectories();
    expect(dirs.sycamore).toBe(`${HOME}/.sycamore`);
    expect(dirs.handlers).toBe(`${HOME}/.sycamore/handlers`);
    expect(dirs.memory).toBe(`${HOME}/.sycamore/memory`);
    expect(dirs.addressBook).toBe(`${HOME}/.sycamore/address-book`);
  });

  it("resolves helpers to ~/helpers by default", () => {
    const dirs = resolveDirectories();
    expect(dirs.helpers).toBe(`${HOME}/helpers`);
  });

  it("resolves host directories under home", () => {
    const dirs = resolveDirectories();
    expect(dirs.documents).toBe(`${HOME}/Documents`);
    expect(dirs.downloads).toBe(`${HOME}/Downloads`);
    expect(dirs.pictures).toBe(`${HOME}/Pictures`);
    expect(dirs.music).toBe(`${HOME}/Music`);
    expect(dirs.videos).toBe(`${HOME}/Videos`);
  });

  it("resolves projects to ~/Projects by default", () => {
    const dirs = resolveDirectories();
    expect(dirs.projects).toBe(`${HOME}/Projects`);
  });

  it("applies a projects directory override", () => {
    const dirs = resolveDirectories({ projects: "/srv/work" });
    expect(dirs.projects).toBe("/srv/work");
  });

  it("no resolved path contains a tilde", () => {
    const dirs = resolveDirectories();
    for (const [key, value] of Object.entries(dirs)) {
      expect(value, `${key} should not contain ~`).not.toContain("~");
    }
  });

  it("every resolved path is absolute", () => {
    const dirs = resolveDirectories();
    for (const [key, value] of Object.entries(dirs)) {
      expect(value.startsWith("/"), `${key} should be absolute`).toBe(true);
    }
  });

  // ── Overrides ───────────────────────────────────────────────────

  it("applies a helpers directory override", () => {
    const dirs = resolveDirectories({ helpers: "/opt/custom/scripts" });
    expect(dirs.helpers).toBe("/opt/custom/scripts");
  });

  it("applies a tilde-prefixed override and resolves it", () => {
    const dirs = resolveDirectories({ helpers: "~/my-scripts" });
    expect(dirs.helpers).toBe(`${HOME}/my-scripts`);
    expect(dirs.helpers).not.toContain("~");
  });

  it("applies a sycamore root override and cascades to children", () => {
    const dirs = resolveDirectories({ sycamore: "/opt/agent" });
    expect(dirs.sycamore).toBe("/opt/agent");
    expect(dirs.handlers).toBe("/opt/agent/handlers");
    expect(dirs.memory).toBe("/opt/agent/memory");
    expect(dirs.addressBook).toBe("/opt/agent/address-book");
  });

  it("allows individual child overrides even with a sycamore root override", () => {
    const dirs = resolveDirectories({
      sycamore: "/opt/agent",
      handlers: "/etc/sycamore/handlers",
    });
    expect(dirs.sycamore).toBe("/opt/agent");
    expect(dirs.handlers).toBe("/etc/sycamore/handlers");
    expect(dirs.memory).toBe("/opt/agent/memory");
  });

  it("applies a data directory override", () => {
    const dirs = resolveDirectories({ data: "/mnt/data/sycamore" });
    expect(dirs.data).toBe("/mnt/data/sycamore");
  });
});

describe("applyLegacyProjectsAlias", () => {
  it("bridges a legacy [tasks].workspace_root onto projects when projects is unset", () => {
    const { overrides, usedLegacy } = applyLegacyProjectsAlias({}, "~/LegacyWork/");
    expect(overrides.projects).toBe("~/LegacyWork/");
    expect(usedLegacy).toBe(true);
  });

  it("lets [directories].projects win over the legacy key (no deprecation flag)", () => {
    const { overrides, usedLegacy } = applyLegacyProjectsAlias(
      { projects: "~/NewProjects/" },
      "~/LegacyWork/",
    );
    expect(overrides.projects).toBe("~/NewProjects/");
    expect(usedLegacy).toBe(false);
  });

  it("is a no-op when neither projects nor the legacy key is set", () => {
    const { overrides, usedLegacy } = applyLegacyProjectsAlias({}, undefined);
    expect(overrides.projects).toBeUndefined();
    expect(usedLegacy).toBe(false);
  });

  it("preserves other overrides untouched while bridging", () => {
    const { overrides } = applyLegacyProjectsAlias({ helpers: "/opt/scripts" }, "~/LegacyWork/");
    expect(overrides.helpers).toBe("/opt/scripts");
    expect(overrides.projects).toBe("~/LegacyWork/");
  });
});
