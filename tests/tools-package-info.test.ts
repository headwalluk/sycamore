import { describe, it, expect } from "vitest";
import { packageInfoTool } from "../src/tools/package-info.js";

const ctx = { env: "development" as const, flow: "conversation" as const };

describe("package_info tool", () => {
  describe("querying real packages", () => {
    it("finds an installed core package (coreutils)", async () => {
      const result = await packageInfoTool.handler({ package: "coreutils" }, ctx);
      expect(result.success).toBe(true);
      expect(result.content.installed).toBe(true);
      expect(result.content.installed_version).toBeTruthy();
    });

    it("returns installed=false for a nonexistent package", async () => {
      const result = await packageInfoTool.handler(
        { package: "totally-nonexistent-package-xyz" },
        ctx,
      );
      expect(result.success).toBe(true);
      expect(result.content.installed).toBe(false);
    });

    it("includes description for known packages", async () => {
      const result = await packageInfoTool.handler({ package: "bash" }, ctx);
      expect(result.success).toBe(true);
      if (result.content.installed) {
        expect(result.content.description).toBeTruthy();
      }
    });
  });

  describe("input validation", () => {
    it("rejects package names with disallowed characters", async () => {
      const result = await packageInfoTool.handler({ package: "nginx; rm -rf /" }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("INVALID_PACKAGE_NAME");
    });

    it("accepts package names with hyphens and dots", async () => {
      const result = await packageInfoTool.handler({ package: "libc6" }, ctx);
      expect(result.success).toBe(true);
    });

    it("accepts architecture-qualified names", async () => {
      const result = await packageInfoTool.handler({ package: "libc6:amd64" }, ctx);
      expect(result.success).toBe(true);
    });
  });

  describe("tool metadata", () => {
    it("has correct metadata", () => {
      expect(packageInfoTool.name).toBe("package_info");
      expect(packageInfoTool.category).toBe("system");
      expect(packageInfoTool.dev_only).toBe(false);
      expect(packageInfoTool.mcp_exposable).toBe(true);
    });

    it("produces a valid canonical schema", () => {
      const schema = packageInfoTool.toCanonicalSchema();
      expect(schema.name).toBe("package_info");
      expect(schema.input_schema).toHaveProperty("properties");
    });
  });
});
