/**
 * `sycamore-podman backup` and `restore`, run against stub `podman` and
 * `systemctl` binaries. A volume is a tar file in a temporary directory, so
 * the tests can check what each command leaves behind, including when an
 * export or an import fails part-way.
 */

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(__dirname, "../contrib/podman/sycamore-podman");
const AGENT = "wren";
const SERVICE = `sycamore-${AGENT}.service`;
const HOME_VOLUME = `sycamore-${AGENT}-home`;
const SSH_VOLUME = `sycamore-${AGENT}-ssh`;
const PRIVATE_MODE = 0o600;
const MODE_BITS = 0o777;

let root: string;
let stubDir: string;
let volumesDir: string;
let workDir: string;

const PODMAN_STUB = `#!/bin/bash
set -u
echo "podman $*" >> "\${STUB_ROOT}/calls.log"
volume_file() { echo "\${STUB_ROOT}/volumes/$1.tar"; }
case "$1 \${2:-}" in
  "volume exists") [[ -f "$(volume_file "$3")" ]] ;;
  "volume export")
    [[ "\${FAIL_EXPORT:-}" == "$5" ]] && { echo "export failed" >&2; exit 1; }
    cp "$(volume_file "$5")" "$4" ;;
  "volume rm") rm -f "$(volume_file "$3")" ;;
  "volume create") tar -cf "$(volume_file "$3")" -T /dev/null ;;
  "volume import")
    is_rollback=false; [[ "$4" == *pre-restore* ]] && is_rollback=true
    if [[ "\${FAIL_IMPORT:-}" == "$3" ]] && [[ "\${is_rollback}" == false || -n "\${FAIL_ROLLBACK:-}" ]]; then
      echo "import failed" >&2; exit 1
    fi
    cp "$4" "$(volume_file "$3")" ;;
  exec*)
    if [[ "$*" == *is-system-running* ]]; then echo running; fi
    exit 0 ;;
  *) echo "unexpected podman call: $*" >&2; exit 2 ;;
esac
`;

const SYSTEMCTL_STUB = `#!/bin/bash
set -u
echo "systemctl $*" >> "\${STUB_ROOT}/calls.log"
[[ "$1" == "--user" ]] && shift
case "$1" in
  is-active) [[ -f "\${STUB_ROOT}/active" ]] ;;
  stop) rm -f "\${STUB_ROOT}/active" ;;
  start) touch "\${STUB_ROOT}/active" ;;
  *) exit 0 ;;
esac
`;

/** A tar holding one file, `marker`, with the given text. */
function makeArchive(path: string, marker: string): void {
  const contentDir = mkdtempSync(join(root, "content-"));
  writeFileSync(join(contentDir, "marker"), marker);
  const result = spawnSync("tar", ["-cf", path, "-C", contentDir, "marker"]);
  expect(result.status).toBe(0);
}

function markerIn(archive: string): string {
  const result = spawnSync("tar", ["-xOf", archive, "marker"]);
  return result.stdout.toString();
}

function volume(name: string): string {
  return join(volumesDir, `${name}.tar`);
}

function runScript(
  args: string[],
  extraEnv: Record<string, string> = {},
): {
  status: number | null;
  output: string;
} {
  const result = spawnSync("bash", [SCRIPT, ...args], {
    cwd: workDir,
    env: {
      PATH: `${stubDir}:${process.env.PATH ?? ""}`,
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "home", ".config"),
      XDG_STATE_HOME: join(root, "home", ".local", "state"),
      STUB_ROOT: root,
      ...extraEnv,
    },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function calls(): string[] {
  const log = join(root, "calls.log");
  return existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : [];
}

function isServiceActive(): boolean {
  return existsSync(join(root, "active"));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sycamore-podman-"));
  stubDir = join(root, "bin");
  volumesDir = join(root, "volumes");
  workDir = join(root, "work");
  for (const dir of [stubDir, volumesDir, workDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(stubDir, "podman"), PODMAN_STUB);
  writeFileSync(join(stubDir, "systemctl"), SYSTEMCTL_STUB);
  chmodSync(join(stubDir, "podman"), 0o755);
  chmodSync(join(stubDir, "systemctl"), 0o755);

  // The agent exists: its Quadlet file is where require_agent looks.
  const quadletDir = join(root, "home", ".config", "containers", "systemd");
  mkdirSync(quadletDir, { recursive: true });
  writeFileSync(join(quadletDir, `sycamore-${AGENT}.container`), "[Container]\n");

  makeArchive(volume(HOME_VOLUME), "old home");
  makeArchive(volume(SSH_VOLUME), "old ssh");
  writeFileSync(join(root, "active"), "");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("sycamore-podman backup", () => {
  it("writes both archives private, and starts the agent again", () => {
    const backupDir = join(root, "backups");

    const result = runScript(["backup", AGENT, backupDir]);

    expect(result.status).toBe(0);
    const files = readdirSync(backupDir).sort();
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(statSync(join(backupDir, file)).mode & MODE_BITS).toBe(PRIVATE_MODE);
    }
    const homeFile = files.find((file) => file.startsWith(`${AGENT}-home-`));
    expect(homeFile && markerIn(join(backupDir, homeFile))).toBe("old home");
    expect(isServiceActive()).toBe(true);
    expect(calls()).toContain(`systemctl --user stop ${SERVICE}`);
    expect(calls()).toContain(`systemctl --user start ${SERVICE}`);
  });

  it("writes nothing and starts the agent again when an export fails", () => {
    const backupDir = join(root, "backups");

    const result = runScript(["backup", AGENT, backupDir], { FAIL_EXPORT: SSH_VOLUME });

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/no backup files were written/);
    expect(readdirSync(backupDir)).toEqual([]);
    expect(isServiceActive()).toBe(true);
  });

  it("leaves a stopped agent stopped", () => {
    rmSync(join(root, "active"));

    const result = runScript(["backup", AGENT, join(root, "backups")]);

    expect(result.status).toBe(0);
    expect(isServiceActive()).toBe(false);
    expect(calls()).not.toContain(`systemctl --user start ${SERVICE}`);
  });
});

describe("sycamore-podman restore", () => {
  let newHome: string;
  let newSsh: string;

  beforeEach(() => {
    newHome = join(workDir, "new-home.tar");
    newSsh = join(workDir, "new-ssh.tar");
    makeArchive(newHome, "new home");
    makeArchive(newSsh, "new ssh");
  });

  it("replaces both volumes and keeps a private copy of the old data", () => {
    const result = runScript(["restore", AGENT, newHome, newSsh]);

    expect(result.status).toBe(0);
    expect(markerIn(volume(HOME_VOLUME))).toBe("new home");
    expect(markerIn(volume(SSH_VOLUME))).toBe("new ssh");
    expect(isServiceActive()).toBe(true);

    const savedRoot = join(root, "home", ".local", "state", "sycamore-podman", AGENT);
    const [savedDir] = readdirSync(savedRoot);
    expect(savedDir).toMatch(/^pre-restore-/);
    const savedHome = join(savedRoot, savedDir ?? "", `${HOME_VOLUME}.tar`);
    expect(markerIn(savedHome)).toBe("old home");
    expect(statSync(savedHome).mode & MODE_BITS).toBe(PRIVATE_MODE);
  });

  it("refuses an unreadable archive before stopping anything", () => {
    writeFileSync(newSsh, "this is not a tar archive");

    const result = runScript(["restore", AGENT, newHome, newSsh]);

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/isn't a readable archive/);
    expect(calls().some((call) => call.includes("stop"))).toBe(false);
    expect(markerIn(volume(HOME_VOLUME))).toBe("old home");
  });

  it.each([
    ["the second import", SSH_VOLUME],
    ["the first import", HOME_VOLUME],
  ])("puts the previous data back and starts the agent when %s fails", (unusedLabel, failing) => {
    const result = runScript(["restore", AGENT, newHome, newSsh], { FAIL_IMPORT: failing });

    expect(result.status).not.toBe(0);
    expect(result.output).toMatch(/putting wren's previous data back/);
    expect(markerIn(volume(HOME_VOLUME))).toBe("old home");
    expect(markerIn(volume(SSH_VOLUME))).toBe("old ssh");
    expect(isServiceActive()).toBe(true);
  });

  it("names the saved copy when even putting the old data back fails", () => {
    const result = runScript(["restore", AGENT, newHome, newSsh], {
      FAIL_IMPORT: SSH_VOLUME,
      FAIL_ROLLBACK: "1",
    });

    expect(result.status).not.toBe(0);
    expect(markerIn(volume(HOME_VOLUME))).toBe("old home");
    expect(result.output).toMatch(
      /couldn't put sycamore-wren-ssh back; its previous contents are in .*pre-restore-.*sycamore-wren-ssh\.tar/,
    );
    expect(isServiceActive()).toBe(true);
  });
});
