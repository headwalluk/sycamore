import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGroupGid } from "../src/socket/group.js";

describe("resolveGroupGid", () => {
  let dir: string;
  let groupFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-group-"));
    groupFile = join(dir, "group");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the gid for a matching group name", () => {
    writeFileSync(groupFile, "root:x:0:\nusers:x:100:alice,bob\nstaff:x:50:\n");
    expect(resolveGroupGid("users", groupFile)).toBe(100);
    expect(resolveGroupGid("root", groupFile)).toBe(0);
    expect(resolveGroupGid("staff", groupFile)).toBe(50);
  });

  it("ignores comments and blank lines", () => {
    writeFileSync(groupFile, "# comment\n\nusers:x:100:\n");
    expect(resolveGroupGid("users", groupFile)).toBe(100);
  });

  it("trims the requested group name", () => {
    writeFileSync(groupFile, "users:x:100:\n");
    expect(resolveGroupGid("  users  ", groupFile)).toBe(100);
  });

  it("throws when the group is not present", () => {
    writeFileSync(groupFile, "users:x:100:\n");
    expect(() => resolveGroupGid("missing", groupFile)).toThrow(/not found/);
  });

  it("throws on an empty group name", () => {
    writeFileSync(groupFile, "users:x:100:\n");
    expect(() => resolveGroupGid("   ", groupFile)).toThrow(/empty group name/);
  });

  it("throws when the gid field is non-numeric", () => {
    writeFileSync(groupFile, "broken:x:notanumber:\n");
    expect(() => resolveGroupGid("broken", groupFile)).toThrow(/invalid gid/);
  });
});
