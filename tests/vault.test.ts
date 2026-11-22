import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createVault, type Vault } from "../src/vault/index.js";

/**
 * Seed a file under the fake Sycamore root, creating parent dirs as needed.
 * Returns the absolute path.
 */
function seed(root: string, relPath: string, content: string): string {
  const abs = join(root, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf-8");
  return abs;
}

/** An ISO string `days` before now, for age-based prune tests. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

describe("vault", () => {
  let root: string;
  let vault: Vault;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-vault-"));
    vault = createVault(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe("getKey", () => {
    it("returns a memory file's path relative to the Sycamore root", () => {
      expect(vault.getKey(join(root, "memory", "core.md"))).toBe("memory/core.md");
    });

    it("returns an address-book bio's path relative to the Sycamore root", () => {
      expect(vault.getKey(join(root, "address-book", "paul-faulkner.md"))).toBe(
        "address-book/paul-faulkner.md",
      );
    });

    it("accepts a path already relative to the root and returns the same key", () => {
      expect(vault.getKey("memory/long-term/2026-06-20-dream.md")).toBe(
        "memory/long-term/2026-06-20-dream.md",
      );
    });

    it("versions the root-level SOUL.md and SAFETY.md", () => {
      expect(vault.getKey("SOUL.md")).toBe("SOUL.md");
      expect(vault.getKey("SAFETY.md")).toBe("SAFETY.md");
    });

    it("refuses a file outside the versionable markdown domain", () => {
      // Under the root and markdown, but not in memory/ or address-book/.
      expect(() => vault.getKey("data/notes.md")).toThrow(/versionable domain/);
    });

    it("refuses a non-markdown file even inside the domain", () => {
      expect(() => vault.getKey("memory/core.txt")).toThrow(/non-markdown/);
    });

    it("refuses the operator's TOML and the secrets store", () => {
      expect(() => vault.getKey("sycamore.toml")).toThrow();
      expect(() => vault.getKey("data/secrets.enc")).toThrow();
    });

    it("refuses a path that escapes the Sycamore root", () => {
      expect(() => vault.getKey("../evil.md")).toThrow(/outside the Sycamore root/);
    });

    it("refuses to version a file inside the vault itself", () => {
      expect(() => vault.getKey("vault/memory/core.md/2026-06-20T00-00-00.000Z.md")).toThrow(
        /inside the vault/,
      );
    });
  });

  describe("backup", () => {
    it("returns null when there is no live file to back up", () => {
      expect(vault.backup("memory/core.md")).toBeNull();
    });

    it("archives the current content under a version mirroring the tree", () => {
      seed(root, "memory/core.md", "v1 content\n");
      const version = vault.backup("memory/core.md", "2026-06-20T08:15:00.000Z");

      expect(version).not.toBeNull();
      expect(version?.key).toBe("memory/core.md");
      expect(version?.dateTime).toBe("2026-06-20T08:15:00.000Z");
      // Stored at vault/<key>/<encoded>.md, colons swapped for hyphens.
      expect(version?.versionPath).toBe(
        join(root, "vault", "memory", "core.md", "2026-06-20T08-15-00.000Z.md"),
      );
      expect(readFileSync(version!.versionPath, "utf-8")).toBe("v1 content\n");
    });

    it("does not disturb the live file", () => {
      const abs = seed(root, "address-book/paul.md", "live\n");
      vault.backup("address-book/paul.md");
      expect(readFileSync(abs, "utf-8")).toBe("live\n");
    });
  });

  describe("listVersions", () => {
    it("returns nothing for a file with no history", () => {
      expect(vault.listVersions("memory/core.md")).toEqual([]);
    });

    it("returns versions newest-first with round-tripped timestamps", () => {
      const abs = seed(root, "memory/core.md", "a\n");
      vault.backup(abs, "2026-06-18T10:00:00.000Z");
      writeFileSync(abs, "b\n");
      vault.backup(abs, "2026-06-19T10:00:00.000Z");
      writeFileSync(abs, "c\n");
      vault.backup(abs, "2026-06-20T10:00:00.000Z");

      const versions = vault.listVersions(abs);
      expect(versions.map((v) => v.dateTime)).toEqual([
        "2026-06-20T10:00:00.000Z",
        "2026-06-19T10:00:00.000Z",
        "2026-06-18T10:00:00.000Z",
      ]);
    });
  });

  describe("restore", () => {
    it("rewrites the live file with the chosen version's content", () => {
      const abs = seed(root, "address-book/paul.md", "original\n");
      vault.backup(abs, "2026-06-01T00:00:00.000Z");
      writeFileSync(abs, "tidied-but-wrong\n");

      const result = vault.restore(abs, "2026-06-01T00:00:00.000Z");

      expect(readFileSync(abs, "utf-8")).toBe("original\n");
      expect(result.restored.dateTime).toBe("2026-06-01T00:00:00.000Z");
    });

    it("snapshots the current file first, so the restore is itself reversible", () => {
      const abs = seed(root, "address-book/paul.md", "original\n");
      vault.backup(abs, "2026-06-01T00:00:00.000Z");
      writeFileSync(abs, "tidied-but-wrong\n");

      const result = vault.restore(abs, "2026-06-01T00:00:00.000Z");

      expect(result.previousSnapshot).not.toBeNull();
      // The pre-restore snapshot holds the content we just rolled back from,
      // so it can be re-applied if the restore was a mistake.
      expect(readFileSync(result.previousSnapshot!.versionPath, "utf-8")).toBe(
        "tidied-but-wrong\n",
      );
    });

    it("throws when no version matches the requested instant", () => {
      seed(root, "memory/core.md", "x\n");
      vault.backup("memory/core.md", "2026-06-01T00:00:00.000Z");
      expect(() => vault.restore("memory/core.md", "2020-01-01T00:00:00.000Z")).toThrow(
        /no version/,
      );
    });
  });

  describe("prune", () => {
    it("keeps the most recent minKeep versions regardless of age", () => {
      const abs = seed(root, "memory/core.md", "x\n");
      // Five versions, all ancient (well beyond retention).
      for (const d of [400, 300, 200, 100, 50]) {
        vault.backup(abs, daysAgo(d));
      }

      const result = vault.prune(abs, { retentionDays: 30, minKeep: 2 });

      // Despite all being older than 30 days, the newest 2 survive.
      expect(result.kept).toHaveLength(2);
      expect(result.deleted).toHaveLength(3);
      expect(result.kept.every((v) => existsSync(v.versionPath))).toBe(true);
      expect(result.deleted.every((v) => !existsSync(v.versionPath))).toBe(true);
    });

    it("deletes versions older than retentionDays once minKeep is satisfied", () => {
      const abs = seed(root, "memory/core.md", "x\n");
      // Capture each instant once — daysAgo() re-reads the clock, so recomputing
      // it for the assertion would drift by a few ms and never match.
      const recent1 = daysAgo(1);
      const recent2 = daysAgo(2);
      const ancient = daysAgo(90);
      vault.backup(abs, recent1); // recent — kept by retention
      vault.backup(abs, recent2); // recent — kept by retention
      vault.backup(abs, ancient); // old — beyond minKeep, deleted

      const result = vault.prune(abs, { retentionDays: 30, minKeep: 1 });

      expect(result.kept.map((v) => v.dateTime).sort()).toEqual([recent1, recent2].sort());
      expect(result.deleted.map((v) => v.dateTime)).toEqual([ancient]);
    });

    it("is a no-op on a file with no history", () => {
      seed(root, "memory/core.md", "x\n");
      const result = vault.prune("memory/core.md", { retentionDays: 30, minKeep: 5 });
      expect(result.deleted).toEqual([]);
      expect(result.kept).toEqual([]);
    });
  });
});
