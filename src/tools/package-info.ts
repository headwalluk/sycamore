/**
 * package_info tool — query Debian/Ubuntu package metadata.
 *
 * Checks whether a package exists in the repositories, whether it's
 * installed, and relevant version information. Uses dpkg-query for
 * installed state and apt-cache for repository metadata. Read-only,
 * no side effects — never installs or modifies anything.
 *
 * Critical for tool-server deployments: "what version of PostgreSQL
 * is on this box?", "is imagemagick installed?", "are there updates?"
 */

import { execFile } from "node:child_process";
import { log } from "../lib/log.js";
import type { Tool, ToolResult } from "./types.js";

export interface PackageInfoInput {
  package: string;
}

export interface PackageInfoOutput {
  package: string;
  installed: boolean;
  installed_version?: string;
  available_version?: string;
  description?: string;
  architecture?: string;
  status?: string;
}

const TIMEOUT_MS = 10_000;

/** Allowed characters in package names: alphanumeric, hyphens, dots, plus, colon. */
const PACKAGE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9.+\-:]*$/;

function run(
  cmd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: TIMEOUT_MS }, (error, stdout, stderr) => {
      const code = error && "code" in error ? ((error.code as number) ?? 1) : error ? 1 : 0;
      resolve({ stdout, stderr, code });
    });
  });
}

export const packageInfoTool: Tool<PackageInfoInput, PackageInfoOutput> = {
  name: "package_info",
  description:
    "Query package information on Debian/Ubuntu systems. Returns whether a package is " +
    "installed, its installed version, the version available in repositories, and a " +
    "description. Use this to check software versions, find available packages, or " +
    'verify installations. Examples: "nginx", "postgresql-16", "imagemagick".',

  input_schema: {
    type: "object",
    properties: {
      package: {
        type: "string",
        description: 'The package name to look up. Examples: "nginx", "postgresql", "curl".',
      },
    },
    required: ["package"],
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

  async handler(input: PackageInfoInput): Promise<ToolResult<PackageInfoOutput>> {
    const pkg = input.package.trim();

    if (!PACKAGE_NAME_PATTERN.test(pkg)) {
      return {
        success: false,
        content: { package: pkg, installed: false },
        error: {
          code: "INVALID_PACKAGE_NAME",
          message: "Package name contains disallowed characters.",
        },
      };
    }

    log.debug("package_info", { package: pkg });

    // Check installed state via dpkg-query.
    const dpkg = await run("dpkg-query", [
      "--showformat=${Status}|||${Version}|||${Architecture}|||${Description}",
      "--show",
      pkg,
    ]);

    let installed = false;
    let installedVersion: string | undefined;
    let architecture: string | undefined;
    let description: string | undefined;
    let status: string | undefined;

    if (dpkg.code === 0 && dpkg.stdout.trim().length > 0) {
      const parts = dpkg.stdout.trim().split("|||");
      status = parts[0] ?? "";
      installed = status.includes("install ok installed");
      installedVersion = parts[1] || undefined;
      architecture = parts[2] || undefined;
      // dpkg descriptions can be multi-line; take just the first line.
      const fullDesc = parts[3] ?? "";
      description = fullDesc.split("\n")[0] || undefined;
    }

    // Check repository version via apt-cache.
    const aptCache = await run("apt-cache", ["policy", pkg]);

    let availableVersion: string | undefined;
    if (aptCache.code === 0) {
      const candidateMatch = aptCache.stdout.match(/Candidate:\s*(\S+)/);
      if (candidateMatch && candidateMatch[1] !== "(none)") {
        availableVersion = candidateMatch[1];
      }

      // If dpkg didn't find a description, try apt-cache show.
      if (!description) {
        const aptShow = await run("apt-cache", ["show", pkg]);
        if (aptShow.code === 0) {
          const descMatch = aptShow.stdout.match(/^Description(?:-en)?:\s*(.+)$/m);
          if (descMatch) {
            description = descMatch[1];
          }
        }
      }
    }

    // If neither dpkg nor apt-cache found anything, the package doesn't exist.
    if (!installed && !availableVersion && !description) {
      return {
        success: true,
        content: { package: pkg, installed: false },
      };
    }

    return {
      success: true,
      content: {
        package: pkg,
        installed,
        ...(installedVersion && { installed_version: installedVersion }),
        ...(availableVersion && { available_version: availableVersion }),
        ...(description && { description }),
        ...(architecture && { architecture }),
        ...(status && { status }),
      },
    };
  },
};
