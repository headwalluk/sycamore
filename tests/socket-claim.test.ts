import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimSocketPath } from "../src/socket/claim.js";
import { preflightChatSocketDir } from "../src/socket/preflight.js";

const PROBE_TIMEOUT_MS = 500;

describe("claimSocketPath", () => {
  let workDir: string;
  let socketPath: string;
  let liveServer: Server | undefined;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "sycamore-claim-"));
    socketPath = join(workDir, "agent.sock");
    liveServer = undefined;
  });

  afterEach(async () => {
    if (liveServer) await new Promise<void>((resolve) => liveServer?.close(() => resolve()));
    rmSync(workDir, { recursive: true, force: true });
  });

  it("does nothing when nothing is at the path", async () => {
    await claimSocketPath(socketPath, PROBE_TIMEOUT_MS);
    expect(existsSync(socketPath)).toBe(false);
  });

  it("removes a stale socket left by a process that died", async () => {
    // A SIGKILLed listener leaves its socket file behind with nobody on it.
    const script =
      "const p = process.argv[1];" +
      "require('node:net').createServer().listen(p, () => process.kill(process.pid, 'SIGKILL'));";
    spawnSync(process.execPath, ["-e", script, socketPath]);
    expect(existsSync(socketPath)).toBe(true);

    await claimSocketPath(socketPath, PROBE_TIMEOUT_MS);
    expect(existsSync(socketPath)).toBe(false);
  });

  it("refuses to start when a daemon is listening, and leaves its socket alone", async () => {
    const server = createServer();
    liveServer = server;
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));

    await expect(claimSocketPath(socketPath, PROBE_TIMEOUT_MS)).rejects.toThrow(
      /already listening/,
    );
    expect(existsSync(socketPath)).toBe(true);
  });

  it("refuses to remove a path that isn't a socket", async () => {
    writeFileSync(socketPath, "not a socket");

    await expect(claimSocketPath(socketPath, PROBE_TIMEOUT_MS)).rejects.toThrow(/isn't a socket/);
    expect(existsSync(socketPath)).toBe(true);
  });
});

describe("preflightChatSocketDir sticky bit", () => {
  let socketDir: string;

  beforeEach(() => {
    socketDir = mkdtempSync(join(tmpdir(), "sycamore-sockdir-"));
  });

  afterEach(() => {
    rmSync(socketDir, { recursive: true, force: true });
  });

  it("refuses a shared socket directory without the sticky bit", () => {
    chmodSync(socketDir, 0o2775);
    expect(() => preflightChatSocketDir(socketDir, [])).toThrow(/missing the sticky bit/);
  });

  it("gets past the sticky-bit check when the bit is set", () => {
    chmodSync(socketDir, 0o3775);
    // Later checks (the sycamore group) may still fail on a test host;
    // only the sticky-bit refusal matters here.
    let message = "";
    try {
      preflightChatSocketDir(socketDir, []);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toMatch(/sticky/);
  });
});
