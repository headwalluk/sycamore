/**
 * Tests for first-run provisioning.
 *
 * The provision() function copies stock templates into the operator's
 * ~/.sycamore/ tree when files are absent and never overwrites existing
 * operator edits. SAFETY.md (M25) is the newest file on this path;
 * these tests cover it alongside the existing SOUL.md seed.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provision } from "../src/provision.js";

describe("provision", () => {
  let root: string;
  let templatesDir: string;
  let assetsDir: string;
  let sycamoreDir: string;
  let memoryDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-provision-"));
    templatesDir = join(root, "templates");
    assetsDir = join(root, "assets");
    sycamoreDir = join(root, "sycamore");
    memoryDir = join(sycamoreDir, "memory");

    mkdirSync(templatesDir, { recursive: true });
    mkdirSync(join(templatesDir, "memory", "long-term"), { recursive: true });
    mkdirSync(join(templatesDir, "memory", "short-term"), { recursive: true });
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(sycamoreDir, { recursive: true });
    mkdirSync(memoryDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("seeds SAFETY.md from the stock template when absent", () => {
    writeFileSync(
      join(templatesDir, "SAFETY.md"),
      "# Stock safety\nPause before destructive actions.",
    );

    provision({ templatesDir, assetsDir, sycamoreDir, memoryDir });

    const seeded = readFileSync(join(sycamoreDir, "SAFETY.md"), "utf-8");
    expect(seeded).toContain("Pause before destructive actions");
  });

  it("leaves an existing SAFETY.md alone (never overwrites operator edits)", () => {
    writeFileSync(join(templatesDir, "SAFETY.md"), "# Stock safety\nStock content.");
    const operatorContent = "# My safety\nOperator's custom rules.";
    writeFileSync(join(sycamoreDir, "SAFETY.md"), operatorContent);

    provision({ templatesDir, assetsDir, sycamoreDir, memoryDir });

    const after = readFileSync(join(sycamoreDir, "SAFETY.md"), "utf-8");
    expect(after).toBe(operatorContent);
  });

  it("does not create SAFETY.md when the stock template is missing", () => {
    // No templates/SAFETY.md written — simulate a source tree that
    // predates M25 or a distribution built without safety content.
    provision({ templatesDir, assetsDir, sycamoreDir, memoryDir });

    expect(existsSync(join(sycamoreDir, "SAFETY.md"))).toBe(false);
  });

  it("seeds SOUL.md alongside SAFETY.md on first run", () => {
    writeFileSync(join(templatesDir, "SOUL.md"), "# Identity\nYou are Sycamore.");
    writeFileSync(join(templatesDir, "SAFETY.md"), "# Safety\nPause.");

    provision({ templatesDir, assetsDir, sycamoreDir, memoryDir });

    expect(readFileSync(join(sycamoreDir, "SOUL.md"), "utf-8")).toContain("You are Sycamore");
    expect(readFileSync(join(sycamoreDir, "SAFETY.md"), "utf-8")).toContain("Pause");
  });
});
