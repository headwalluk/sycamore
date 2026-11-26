/**
 * network_info tool — local network configuration.
 *
 * Returns interface details, IP addresses, hostname, and DNS resolvers.
 * Uses Node's os module for interfaces and parses /etc/resolv.conf for
 * DNS — no shell_exec required.
 *
 * Critical for tool-server deployments: "what's this box's IP?",
 * "is the network configured correctly?"
 */

import { hostname as osHostname, networkInterfaces } from "node:os";
import { readFile } from "node:fs/promises";
import { log } from "../lib/log.js";
import type { Tool, ToolResult } from "./types.js";

export interface NetworkInfoOutput {
  hostname: string;
  interfaces: InterfaceInfo[];
  dns_servers: string[];
}

export interface InterfaceInfo {
  name: string;
  addresses: AddressInfo[];
  mac?: string;
}

export interface AddressInfo {
  address: string;
  family: "IPv4" | "IPv6";
  netmask: string;
  internal: boolean;
}

async function parseDnsServers(): Promise<string[]> {
  try {
    const content = await readFile("/etc/resolv.conf", "utf-8");
    return content
      .split("\n")
      .filter((line) => line.startsWith("nameserver"))
      .map((line) => line.replace(/^nameserver\s+/, "").trim())
      .filter((addr) => addr.length > 0);
  } catch (error) {
    log.debug("network_info: can't read /etc/resolv.conf", { error });
    return [];
  }
}

export const networkInfoTool: Tool<Record<string, never>, NetworkInfoOutput> = {
  name: "network_info",
  description:
    "Return local network configuration: hostname, network interfaces with IP addresses " +
    "and MAC addresses, and DNS resolver addresses. No input required. Useful for checking " +
    "connectivity, finding this node's IP, or diagnosing network configuration.",

  input_schema: {
    type: "object",
    properties: {},
    required: [],
  },

  category: "system",
  capability_tags: [],
  required_scopes: ["chat"],
  available_in: ["conversation", "task_iteration", "handler", "always"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: true,

  toCanonicalSchema() {
    return {
      name: this.name,
      description: this.description,
      input_schema: this.input_schema,
    };
  },

  async handler(): Promise<ToolResult<NetworkInfoOutput>> {
    const ifaces = networkInterfaces();
    const interfaces: InterfaceInfo[] = [];

    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!addrs) continue;

      const addresses: AddressInfo[] = addrs.map((a) => ({
        address: a.address,
        family: a.family as "IPv4" | "IPv6",
        netmask: a.netmask,
        internal: a.internal,
      }));

      const mac = addrs.find((a) => a.mac && a.mac !== "00:00:00:00:00:00")?.mac;

      interfaces.push({ name, addresses, ...(mac && { mac }) });
    }

    const dnsServers = await parseDnsServers();

    const result: NetworkInfoOutput = {
      hostname: osHostname(),
      interfaces,
      dns_servers: dnsServers,
    };

    log.debug("network_info", {
      hostname: result.hostname,
      interfaceCount: interfaces.length,
      dnsCount: dnsServers.length,
    });

    return { success: true, content: result };
  },
};
