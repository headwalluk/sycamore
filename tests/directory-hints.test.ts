import { describe, it, expect } from "vitest";
import {
  renderDirectoryHintsBlock,
  appendDirectoryHintsBlock,
  type DirectoryHintInputs,
} from "../src/lib/directory-hints.js";
import type { SystemBlock } from "../src/providers/types.js";

const standardInputs: DirectoryHintInputs = {
  projects: "/home/coop/Projects/",
  documents: "/home/coop/Documents",
  pictures: "/home/coop/Pictures",
  downloads: "/home/coop/Downloads",
  music: "/home/coop/Music",
  videos: "/home/coop/Videos",
  sycamore: "/home/coop/.sycamore",
  docs: "/home/coop/.local/share/sycamore/docs",
  sycamoreVersion: "0.59.2",
};

describe("renderDirectoryHintsBlock", () => {
  it("uses absolute paths and never echoes a tilde", () => {
    const block = renderDirectoryHintsBlock(standardInputs);
    expect(block.text).toContain("/home/coop/Projects");
    expect(block.text).toContain("/home/coop/Documents");
    expect(block.text).toContain("/home/coop/Pictures");
    expect(block.text).not.toMatch(/~\//);
  });

  it("strips trailing slashes for consistent table alignment", () => {
    // Caller passed "/home/coop/Projects/" — block should show
    // "/home/coop/Projects" (no trailing slash) so the table aligns.
    const block = renderDirectoryHintsBlock(standardInputs);
    expect(block.text).not.toMatch(/Projects\/\s/);
    expect(block.text).toMatch(/Projects {2,}/); // followed by spaces, not "/"
  });

  it("describes each conventional directory in the body", () => {
    const block = renderDirectoryHintsBlock(standardInputs);
    expect(block.text).toMatch(/Projects.*Multi-file work/);
    expect(block.text).toMatch(/Documents.*Standalone documents/);
    expect(block.text).toMatch(/Pictures.*Image files/);
    expect(block.text).toMatch(/Downloads.*Transient/);
    expect(block.text).toMatch(/Music.*Audio/);
    expect(block.text).toMatch(/Videos.*Video/);
  });

  it("includes the Sycamore-state guidance with the redaction placeholder", () => {
    const block = renderDirectoryHintsBlock(standardInputs);
    expect(block.text).toContain("/home/coop/.sycamore/sycamore.toml");
    expect(block.text).toMatch(/\[redacted secret: <name>\]/);
    expect(block.text).toMatch(/operator-owned/);
  });

  it("says which Sycamore version is running from the npm package, and where its docs are", () => {
    const block = renderDirectoryHintsBlock(standardInputs);
    expect(block.text).toContain(
      "You are running Sycamore v0.59.2, installed from the npm package.",
    );
    expect(block.text).toContain(
      "Sycamore's documentation is in /home/coop/.local/share/sycamore/docs/.",
    );
  });

  it("names the source checkout when Sycamore runs from one", () => {
    const block = renderDirectoryHintsBlock({
      ...standardInputs,
      sourceCheckout: "/usr/local/src/sycamore",
    });
    expect(block.text).toContain(
      "You are running Sycamore v0.59.2, from a source checkout at /usr/local/src/sycamore.",
    );
    expect(block.text).not.toContain("npm package");
  });

  it("frames the locations as defaults, not rules", () => {
    const block = renderDirectoryHintsBlock(standardInputs);
    expect(block.text).toMatch(/defaults/);
    expect(block.text).toMatch(/override these/);
  });

  it("tags the block with ephemeral cache control", () => {
    const block = renderDirectoryHintsBlock(standardInputs);
    expect(block.cacheControl).toBe("ephemeral");
  });

  it("reflects operator overrides in the rendered paths", () => {
    // Operator with `[directories].pictures = "/srv/photos"` etc.
    const overridden: DirectoryHintInputs = {
      ...standardInputs,
      pictures: "/srv/photos",
      documents: "/work/docs",
      sycamore: "/opt/agent",
    };
    const block = renderDirectoryHintsBlock(overridden);
    expect(block.text).toContain("/srv/photos");
    expect(block.text).toContain("/work/docs");
    expect(block.text).toContain("/opt/agent/sycamore.toml");
    expect(block.text).not.toContain("/home/coop/Pictures");
  });
});

describe("appendDirectoryHintsBlock", () => {
  it("pushes one block when inputs are provided", () => {
    const system: SystemBlock[] = [];
    appendDirectoryHintsBlock(system, standardInputs);
    expect(system).toHaveLength(1);
    expect(system[0]?.text).toContain("Conventional locations");
  });

  it("is a no-op when inputs are undefined", () => {
    const system: SystemBlock[] = [];
    appendDirectoryHintsBlock(system, undefined);
    expect(system).toHaveLength(0);
  });
});
