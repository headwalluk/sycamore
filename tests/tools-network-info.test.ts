import { describe, it, expect } from "vitest";
import { networkInfoTool } from "../src/tools/network-info.js";

const ctx = { env: "development" as const, flow: "conversation" as const };

describe("network_info tool", () => {
  it("returns a successful result with all expected fields", async () => {
    const result = await networkInfoTool.handler({}, ctx);
    expect(result.success).toBe(true);

    const content = result.content;
    expect(typeof content.hostname).toBe("string");
    expect(content.hostname.length).toBeGreaterThan(0);
    expect(Array.isArray(content.interfaces)).toBe(true);
    expect(Array.isArray(content.dns_servers)).toBe(true);
  });

  it("includes at least the loopback interface", async () => {
    const result = await networkInfoTool.handler({}, ctx);
    const loopback = result.content.interfaces.find(
      (iface) => iface.name === "lo" || iface.addresses.some((a) => a.internal),
    );
    expect(loopback).toBeTruthy();
  });

  it("loopback has 127.0.0.1", async () => {
    const result = await networkInfoTool.handler({}, ctx);
    const loopback = result.content.interfaces.find((iface) => iface.name === "lo");
    if (loopback) {
      const ipv4 = loopback.addresses.find((a) => a.family === "IPv4");
      expect(ipv4?.address).toBe("127.0.0.1");
      expect(ipv4?.internal).toBe(true);
    }
  });

  it("addresses have the expected structure", async () => {
    const result = await networkInfoTool.handler({}, ctx);
    for (const iface of result.content.interfaces) {
      expect(typeof iface.name).toBe("string");
      for (const addr of iface.addresses) {
        expect(["IPv4", "IPv6"]).toContain(addr.family);
        expect(typeof addr.address).toBe("string");
        expect(typeof addr.netmask).toBe("string");
        expect(typeof addr.internal).toBe("boolean");
      }
    }
  });

  describe("tool metadata", () => {
    it("has correct metadata", () => {
      expect(networkInfoTool.name).toBe("network_info");
      expect(networkInfoTool.dev_only).toBe(false);
      expect(networkInfoTool.mcp_exposable).toBe(true);
    });

    it("produces a valid canonical schema with no required inputs", () => {
      const schema = networkInfoTool.toCanonicalSchema();
      expect(schema.name).toBe("network_info");
      expect(schema.input_schema).toEqual({
        type: "object",
        properties: {},
        required: [],
      });
    });
  });
});
