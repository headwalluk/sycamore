/**
 * `sycamore-podman`'s TOML string writer, used for the client config it adds
 * on `create`. The function is taken from the script itself and its output
 * parsed back with the same TOML parser Sycamore uses, so a path with
 * spaces, quotes or backslashes must come back exactly as it went in.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "../contrib/podman/sycamore-podman");

/** The script's `toml_string` and `require_toml_safe`, without running the script. */
function scriptFunctions(): string {
  const source = readFileSync(SCRIPT, "utf-8");
  const pick = (name: string): string => {
    const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(source);
    if (!match) throw new Error(`${name} not found in sycamore-podman`);
    return match[0];
  };
  const fail = 'fail() { echo "sycamore-podman: $*" >&2; exit 1; }\n';
  return fail + pick("toml_string") + pick("require_toml_safe");
}

function runBash(
  body: string,
  value: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("bash", ["-c", `${scriptFunctions()}\n${body}`, "bash", value], {
    encoding: "utf-8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("sycamore-podman's client TOML strings", () => {
  it.each([
    "/home/sam/.ssh/id_ed25519",
    "/home/sam carter/.ssh/id work",
    '/home/sam/.ssh/"quoted"',
    "C:\\Users\\sam\\key",
    "/home/sam/ends-with-backslash\\",
    "/home/sam/100% $HOME `ls` key",
  ])("round-trips %s", (value) => {
    const result = runBash('printf "identity = %s\\n" "$(toml_string "$1")"', value);

    expect(result.status).toBe(0);
    expect(parseToml(result.stdout)).toEqual({ identity: value });
  });

  it("refuses a value with a line break before anything is written", () => {
    const result = runBash(
      'require_toml_safe "$1" "the SSH identity path"; echo written',
      "/home/sam/a\nb",
    );

    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("written");
    expect(result.stderr).toMatch(/the SSH identity path contains a line break/);
  });
});
