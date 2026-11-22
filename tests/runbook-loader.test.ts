import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  eventTypeToFilename,
  candidateStems,
  parseRunbook,
  resolveRunbook,
  loadRunbookByPath,
} from "../src/handlers/runbook-loader.js";

describe("handler runbook loader", () => {
  // ── Pure helpers ──────────────────────────────────────────────

  describe("eventTypeToFilename", () => {
    it("replaces dots with underscores", () => {
      expect(eventTypeToFilename("auth.ssh.failed_login")).toBe("auth_ssh_failed_login");
    });

    it("returns the input unchanged when there are no dots", () => {
      expect(eventTypeToFilename("high_cpu")).toBe("high_cpu");
    });

    it("handles single-segment event types", () => {
      expect(eventTypeToFilename("alert")).toBe("alert");
    });
  });

  describe("candidateStems", () => {
    it("returns exact match plus progressively shorter prefixes", () => {
      expect(candidateStems("auth.ssh.failed_login")).toEqual([
        "auth_ssh_failed_login",
        "auth_ssh",
        "auth",
      ]);
    });

    it("returns only the exact match for a single-segment type", () => {
      expect(candidateStems("high_cpu")).toEqual(["high_cpu"]);
    });

    it("returns exact match plus one prefix for two-segment type", () => {
      expect(candidateStems("storage.disk_full")).toEqual(["storage_disk_full", "storage"]);
    });
  });

  // ── Parsing ───────────────────────────────────────────────────

  describe("parseRunbook", () => {
    it("parses frontmatter and body from a full runbook", () => {
      const raw = `---
event_types: ["high_cpu", "high_memory"]
allowed_tools: ["shell_exec", "mail_send"]
model_alias: "CodeMax"
severity_threshold: "warning"
escalate_to: "paul"
---

# High resource usage handler

Check the host and notify Paul if it's a real incident.`;

      const result = parseRunbook("/handlers/high_cpu.md", raw);
      expect(result.path).toBe("/handlers/high_cpu.md");
      expect(result.frontmatter.event_types).toEqual(["high_cpu", "high_memory"]);
      expect(result.frontmatter.allowed_tools).toEqual(["shell_exec", "mail_send"]);
      expect(result.frontmatter.model_alias).toBe("CodeMax");
      expect(result.frontmatter.severity_threshold).toBe("warning");
      expect(result.frontmatter.escalate_to).toBe("paul");
      expect(result.body).toContain("# High resource usage handler");
      expect(result.body).toContain("notify Paul");
    });

    it("returns empty frontmatter for a file with no YAML block", () => {
      const raw = "# Just a plain handler\n\nDo nothing.";
      const result = parseRunbook("/handlers/simple.md", raw);
      expect(result.frontmatter).toEqual({});
      expect(result.body).toBe("# Just a plain handler\n\nDo nothing.");
    });

    it("ignores unknown frontmatter fields", () => {
      const raw = `---
unknown_field: 42
model_alias: "fast"
---

Handler body.`;

      const result = parseRunbook("/handlers/test.md", raw);
      expect(result.frontmatter.model_alias).toBe("fast");
      expect(result.frontmatter).not.toHaveProperty("unknown_field");
    });

    it("filters non-string values from array frontmatter fields", () => {
      const raw = `---
event_types: ["valid", 42, true, "also_valid"]
allowed_tools: ["shell_exec", null]
---

Body.`;

      const result = parseRunbook("/handlers/mixed.md", raw);
      expect(result.frontmatter.event_types).toEqual(["valid", "also_valid"]);
      expect(result.frontmatter.allowed_tools).toEqual(["shell_exec"]);
    });

    it("trims whitespace from the body", () => {
      const raw = `---
model_alias: "default"
---

  Some body text.

`;
      const result = parseRunbook("/handlers/trim.md", raw);
      expect(result.body).toBe("Some body text.");
    });
  });

  // ── File resolution ───────────────────────────────────────────

  describe("resolveRunbook", () => {
    let handlersDir: string;

    beforeEach(async () => {
      handlersDir = await mkdtemp(join(tmpdir(), "sycamore-handlers-"));
    });

    afterEach(async () => {
      await rm(handlersDir, { recursive: true, force: true });
    });

    it("resolves an exact match by event type", async () => {
      await writeFile(join(handlersDir, "high_cpu.md"), "# CPU handler\n\nCheck the host.");
      const result = await resolveRunbook(handlersDir, "high_cpu");
      expect(result.kind).toBe("exact");
      expect(result.runbook).not.toBeNull();
      expect(result.runbook!.body).toContain("CPU handler");
    });

    it("translates dots to underscores for exact match", async () => {
      await writeFile(
        join(handlersDir, "auth_ssh_failed_login.md"),
        "# SSH handler\n\nCheck login.",
      );
      const result = await resolveRunbook(handlersDir, "auth.ssh.failed_login");
      expect(result.kind).toBe("exact");
      expect(result.runbook!.body).toContain("SSH handler");
    });

    it("falls back to a prefix match when exact is missing", async () => {
      await writeFile(join(handlersDir, "auth.md"), "# Auth handler\n\nGeneric auth.");
      const result = await resolveRunbook(handlersDir, "auth.ssh.failed_login");
      expect(result.kind).toBe("prefix");
      expect(result.runbook!.body).toContain("Auth handler");
    });

    it("prefers longer prefix over shorter prefix", async () => {
      await writeFile(join(handlersDir, "auth_ssh.md"), "# SSH-level handler");
      await writeFile(join(handlersDir, "auth.md"), "# Auth-level handler");
      const result = await resolveRunbook(handlersDir, "auth.ssh.failed_login");
      expect(result.kind).toBe("prefix");
      expect(result.runbook!.body).toContain("SSH-level handler");
    });

    it("falls back to default.md when no match or prefix found", async () => {
      await writeFile(join(handlersDir, "default.md"), "# Default handler\n\nLog and drop.");
      const result = await resolveRunbook(handlersDir, "unknown.event.type");
      expect(result.kind).toBe("default");
      expect(result.runbook!.body).toContain("Default handler");
    });

    it("returns kind=none when no handler found at all", async () => {
      const result = await resolveRunbook(handlersDir, "unknown.event.type");
      expect(result.kind).toBe("none");
      expect(result.runbook).toBeNull();
    });

    it("parses frontmatter from resolved files", async () => {
      const content = `---
allowed_tools: ["shell_exec"]
escalate_to: "paul"
---

# Handler with frontmatter`;

      await writeFile(join(handlersDir, "disk_full.md"), content);
      const result = await resolveRunbook(handlersDir, "disk_full");
      expect(result.kind).toBe("exact");
      expect(result.runbook!.frontmatter.allowed_tools).toEqual(["shell_exec"]);
      expect(result.runbook!.frontmatter.escalate_to).toBe("paul");
    });
  });

  // ── Direct path loading ───────────────────────────────────────

  describe("loadRunbookByPath", () => {
    let handlersDir: string;

    beforeEach(async () => {
      handlersDir = await mkdtemp(join(tmpdir(), "sycamore-handlers-"));
    });

    afterEach(async () => {
      await rm(handlersDir, { recursive: true, force: true });
    });

    it("loads a runbook by absolute path", async () => {
      const filePath = join(handlersDir, "dream.md");
      await writeFile(filePath, "# Dream consolidation\n\nRun the dream process.");
      const result = await loadRunbookByPath(filePath);
      expect(result).not.toBeNull();
      expect(result!.path).toBe(filePath);
      expect(result!.body).toContain("Dream consolidation");
    });

    it("returns null for a nonexistent path", async () => {
      const result = await loadRunbookByPath(join(handlersDir, "nonexistent.md"));
      expect(result).toBeNull();
    });
  });
});
