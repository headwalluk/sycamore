/**
 * service_status tool — query systemd service state.
 *
 * Returns the active state, sub state, description, and uptime of a
 * systemd unit. Supports both system and user services. Critical for
 * read-only tool-server deployments where the central agent needs to
 * check "is nginx running on this box?" without shell_exec.
 */

import { execFile } from "node:child_process";
import { log } from "../lib/log.js";
import type { Tool, ToolResult } from "./types.js";

export interface ServiceStatusInput {
  service: string;
  user?: boolean;
}

export interface ServiceStatusOutput {
  service: string;
  found: boolean;
  active_state?: string;
  sub_state?: string;
  description?: string;
  load_state?: string;
  since?: string;
  pid?: number;
  user_service: boolean;
}

const TIMEOUT_MS = 10_000;

/** Allowed characters in service names: alphanumeric, hyphens, underscores, dots, @. */
const SERVICE_NAME_PATTERN = /^[a-zA-Z0-9@._-]+$/;

function runSystemctl(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile("systemctl", args, { timeout: TIMEOUT_MS }, (error, stdout, stderr) => {
      const code = error && "code" in error ? ((error.code as number) ?? 1) : error ? 1 : 0;
      resolve({ stdout, stderr, code });
    });
  });
}

function parseShowOutput(output: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of output.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    props[key] = value;
  }
  return props;
}

export const serviceStatusTool: Tool<ServiceStatusInput, ServiceStatusOutput> = {
  name: "service_status",
  description:
    "Check the status of a systemd service. Returns active state (active/inactive/failed), " +
    "sub state (running/dead/exited), description, and uptime. Set user=true for user services " +
    "(systemctl --user). Use this to check if services like nginx, postgresql, sshd, etc. are running.",

  input_schema: {
    type: "object",
    properties: {
      service: {
        type: "string",
        description: 'The systemd unit name. Examples: "nginx", "postgresql", "sshd.service".',
      },
      user: {
        type: "boolean",
        description: "If true, query user services (systemctl --user). Default: false.",
      },
    },
    required: ["service"],
  },

  category: "system",
  capability_tags: [],
  required_scopes: ["chat"],
  available_in: ["conversation", "task_iteration", "handler", "always"],
  timeout_seconds: 10,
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

  async handler(input: ServiceStatusInput): Promise<ToolResult<ServiceStatusOutput>> {
    const userService = input.user ?? false;
    const service = input.service.trim();

    if (!SERVICE_NAME_PATTERN.test(service)) {
      return {
        success: false,
        content: { service, found: false, user_service: userService },
        error: {
          code: "INVALID_SERVICE_NAME",
          message: "Service name contains disallowed characters.",
        },
      };
    }

    const args = [
      ...(userService ? ["--user"] : []),
      "show",
      service,
      "--no-pager",
      "--property=ActiveState,SubState,Description,LoadState,ActiveEnterTimestamp,MainPID",
    ];

    log.debug("service_status", { service, user: userService });

    const { stdout, code } = await runSystemctl(args);

    if (code !== 0 && stdout.trim().length === 0) {
      return {
        success: false,
        content: { service, found: false, user_service: userService },
        error: {
          code: "SYSTEMCTL_ERROR",
          message: `systemctl exited with code ${code}. Is systemd available?`,
        },
      };
    }

    const props = parseShowOutput(stdout);

    // LoadState "not-found" means the unit doesn't exist.
    if (props["LoadState"] === "not-found") {
      return {
        success: true,
        content: { service, found: false, user_service: userService },
      };
    }

    const pid = props["MainPID"] ? parseInt(props["MainPID"], 10) : undefined;

    return {
      success: true,
      content: {
        service,
        found: true,
        active_state: props["ActiveState"],
        sub_state: props["SubState"],
        description: props["Description"],
        load_state: props["LoadState"],
        since: props["ActiveEnterTimestamp"] || undefined,
        pid: pid && pid > 0 ? pid : undefined,
        user_service: userService,
      },
    };
  },
};
