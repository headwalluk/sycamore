import { describe, it, expect } from "vitest";
import { serviceStatusTool } from "../src/tools/service-status.js";

const ctx = { env: "development" as const, flow: "conversation" as const };

describe("service_status tool", () => {
  describe("querying real services", () => {
    it("returns status for a known service (ssh or sshd)", async () => {
      // Try sshd first (Debian), fall back to ssh.
      let result = await serviceStatusTool.handler({ service: "sshd" }, ctx);
      if (!result.content.found) {
        result = await serviceStatusTool.handler({ service: "ssh" }, ctx);
      }
      expect(result.success).toBe(true);
      // The service may or may not exist on the CI host, so just check structure.
      if (result.content.found) {
        expect(result.content.active_state).toBeTruthy();
        expect(result.content.sub_state).toBeTruthy();
      }
    });

    it("returns found=false for a nonexistent service", async () => {
      const result = await serviceStatusTool.handler(
        { service: "totally-nonexistent-service-xyz" },
        ctx,
      );
      expect(result.success).toBe(true);
      expect(result.content.found).toBe(false);
    });
  });

  describe("input validation", () => {
    it("rejects service names with disallowed characters", async () => {
      const result = await serviceStatusTool.handler({ service: "nginx; rm -rf /" }, ctx);
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe("INVALID_SERVICE_NAME");
    });

    it("accepts service names with dots and hyphens", async () => {
      const result = await serviceStatusTool.handler({ service: "dbus.service" }, ctx);
      expect(result.success).toBe(true);
      // Whether found or not, validation passed.
    });

    it("accepts template unit names with @", async () => {
      const result = await serviceStatusTool.handler({ service: "getty@tty1" }, ctx);
      expect(result.success).toBe(true);
    });
  });

  describe("tool metadata", () => {
    it("has correct metadata", () => {
      expect(serviceStatusTool.name).toBe("service_status");
      expect(serviceStatusTool.category).toBe("system");
      expect(serviceStatusTool.dev_only).toBe(false);
      expect(serviceStatusTool.mcp_exposable).toBe(true);
    });

    it("produces a valid canonical schema", () => {
      const schema = serviceStatusTool.toCanonicalSchema();
      expect(schema.name).toBe("service_status");
      expect(schema.input_schema).toHaveProperty("properties");
    });
  });
});
