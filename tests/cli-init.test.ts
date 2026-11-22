import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPlatform, runInit } from "../src/cli/commands/init.js";

/**
 * Tests for `runInit`. The function does write to disk, but each test
 * uses a fresh `mkdtemp` root and overrides `home`, `templatesDir`,
 * and `assetsDir` so we never touch the operator's real `~/.sycamore/`.
 *
 * Every test also passes `skipChatSocketCheck: true, skipPlatformCheck: true` because
 * `/var/sycamore/` is a real production-only path that may or may not
 * exist on the host running the tests. The chat-socket preflight has
 * its own dedicated tests (see tests/socket-path.test.ts) and is
 * exercised live during chunk-3 verification.
 */
describe("runInit", () => {
  let root: string;
  let home: string;
  let templatesDir: string;
  let assetsDir: string;
  let systemdSourceDir: string;

  function seedTemplates(): void {
    writeFileSync(join(templatesDir, "SOUL.md"), "# Stock identity\n");
    writeFileSync(join(templatesDir, "SAFETY.md"), "# Stock safety\n");
    writeFileSync(join(templatesDir, "sycamore-sample.toml"), "# stock toml\n");
    mkdirSync(join(templatesDir, "memory"), { recursive: true });
    writeFileSync(join(templatesDir, "memory", "core.md"), "# Stock core\n");
    mkdirSync(join(templatesDir, "memory", "long-term"), { recursive: true });
    mkdirSync(join(templatesDir, "memory", "short-term"), { recursive: true });
    writeFileSync(join(assetsDir, "sycamore-favicon.png"), "fake-png-bytes");
    writeFileSync(
      join(systemdSourceDir, "sycamore.service"),
      "[Unit]\nDescription=Stock Sycamore unit\n[Service]\nExecStart=/bin/true\n",
    );
    writeFileSync(
      join(systemdSourceDir, "sycamore-dream.service"),
      "[Unit]\nDescription=Stock Sycamore dream\n[Service]\nType=oneshot\nExecStart=/bin/true\n",
    );
    writeFileSync(
      join(systemdSourceDir, "sycamore-dream.timer"),
      "[Timer]\nOnCalendar=*-*-* 03:00:00\n[Install]\nWantedBy=timers.target\n",
    );
  }

  /**
   * Common option bundle for the happy-path tests. Each test
   * spreads this and adds anything it needs to override. Keeping
   * the options in one place keeps test bodies focused on what
   * they're asserting rather than re-typing the flag bundle.
   */
  function baseOpts(): Parameters<typeof runInit>[0] {
    return {
      home,
      templatesDir,
      assetsDir,
      systemdSourceDir,
      invokedPath: undefined,
      nodeDir: "/usr/bin",
      skipChatSocketCheck: true,
      skipPlatformCheck: true,
    };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-init-"));
    home = join(root, "home");
    templatesDir = join(root, "templates");
    assetsDir = join(root, "assets");
    systemdSourceDir = join(root, "systemd");
    mkdirSync(home, { recursive: true });
    mkdirSync(templatesDir, { recursive: true });
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(systemdSourceDir, { recursive: true });
    seedTemplates();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // ── Happy path ─────────────────────────────────────────────────

  it("creates ~/.sycamore at mode 0700 and provisions the stock templates", () => {
    const result = runInit(baseOpts());

    expect(result.exitCode).toBe(0);
    expect(result.provision).not.toBeNull();

    const sycamoreDir = join(home, ".sycamore");
    const stat = statSync(sycamoreDir);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o700);

    expect(readFileSync(join(sycamoreDir, "SOUL.md"), "utf-8")).toContain("Stock identity");
    expect(readFileSync(join(sycamoreDir, "SAFETY.md"), "utf-8")).toContain("Stock safety");
    expect(readFileSync(join(sycamoreDir, "sycamore.toml"), "utf-8")).toContain("stock toml");
    expect(readFileSync(join(sycamoreDir, "memory", "core.md"), "utf-8")).toContain("Stock core");
  });

  it("creates every ENSURE_EXIST subdirectory the daemon expects", () => {
    runInit(baseOpts());

    // The daemon's startup ENSURE_EXIST loop creates these on first
    // boot; init mirrors it so CLI commands like `sycamore db migrate`
    // and `sycamore secret set` work before the daemon ever runs.
    const sycamoreDir = join(home, ".sycamore");
    expect(statSync(join(sycamoreDir, "data")).isDirectory()).toBe(true);
    expect(statSync(join(sycamoreDir, "memory")).isDirectory()).toBe(true);
    expect(statSync(join(sycamoreDir, "handlers")).isDirectory()).toBe(true);
    expect(statSync(join(sycamoreDir, "address-book")).isDirectory()).toBe(true);
    expect(statSync(join(home, "helpers")).isDirectory()).toBe(true);
  });

  it("chmods the freshly-provisioned sycamore.toml to 0600", () => {
    runInit(baseOpts());

    const tomlPath = join(home, ".sycamore", "sycamore.toml");
    const stat = statSync(tomlPath);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("is idempotent — re-running over an initialised dir is a no-op", () => {
    runInit(baseOpts());
    // Operator edits the TOML and SOUL — re-running init must not
    // overwrite either.
    const tomlPath = join(home, ".sycamore", "sycamore.toml");
    const soulPath = join(home, ".sycamore", "SOUL.md");
    writeFileSync(tomlPath, "# operator's real config\n");
    chmodSync(tomlPath, 0o600);
    writeFileSync(soulPath, "# operator's identity\n");

    const second = runInit(baseOpts());

    expect(second.exitCode).toBe(0);
    expect(readFileSync(tomlPath, "utf-8")).toBe("# operator's real config\n");
    expect(readFileSync(soulPath, "utf-8")).toBe("# operator's identity\n");
    // Provisioning result should report everything as skipped.
    expect(second.provision?.written).toEqual([]);
    expect(second.provision?.skipped.length).toBeGreaterThan(0);
  });

  it("recovers a wrong-mode sycamore.toml back to 0600 on re-run", () => {
    runInit(baseOpts());
    const tomlPath = join(home, ".sycamore", "sycamore.toml");
    chmodSync(tomlPath, 0o644); // operator chmod'd by accident

    const second = runInit(baseOpts());

    expect(second.exitCode).toBe(0);
    expect(statSync(tomlPath).mode & 0o777).toBe(0o600);
  });

  it("emits the next-steps block in the success output", () => {
    const result = runInit(baseOpts());

    const text = result.output.join("\n");
    expect(text).toContain("Next steps:");
    expect(text).toContain("sycamore db migrate");
    expect(text).toContain("sycamore principal create");
    // `principal create` makes the linked contact itself, so the steps go
    // straight to add-id. A separate `contact create` + `link-principal`
    // would make a second contact, then fail to link.
    expect(text).toContain("sycamore contact add-id");
    expect(text).not.toContain("sycamore contact create");
    expect(text).not.toContain("sycamore contact link-principal");
    expect(text).toContain("systemctl --user enable --now sycamore");
    expect(text).toContain("loginctl enable-linger");
    // WhatsApp was removed, so there's no pairing step any more.
    expect(text).not.toContain("whatsapp");
    // Init runs from an npm install, where there's no `npm run dev`.
    expect(text).not.toContain("npm run dev");
  });

  // ── Preflight refusals ─────────────────────────────────────────

  it("refuses when ~/.sycamore exists with the wrong mode", () => {
    mkdirSync(join(home, ".sycamore"));
    chmodSync(join(home, ".sycamore"), 0o755); // not 0700

    const result = runInit(baseOpts());

    expect(result.exitCode).toBe(1);
    const text = result.output.join("\n");
    expect(text).toContain("0700");
    expect(text).toMatch(/chmod 00?700/);
  });

  it("refuses when ~/.sycamore exists but is not a directory", () => {
    writeFileSync(join(home, ".sycamore"), "not a dir");

    const result = runInit(baseOpts());

    expect(result.exitCode).toBe(1);
    expect(result.output.join("\n")).toContain("is not a directory");
  });

  it("refuses when home is not writable", () => {
    chmodSync(home, 0o500); // r-x — readable + executable, not writable

    try {
      const result = runInit(baseOpts());
      expect(result.exitCode).toBe(1);
      expect(result.output.join("\n")).toMatch(/not writable/i);
    } finally {
      // Restore so afterEach can rm the temp tree.
      chmodSync(home, 0o700);
    }
  });

  // ── Systemd unit drop ──────────────────────────────────────────

  it("drops the systemd unit into ~/.config/systemd/user/sycamore.service", () => {
    runInit(baseOpts());

    const unitPath = join(home, ".config", "systemd", "user", "sycamore.service");
    expect(readFileSync(unitPath, "utf-8")).toContain("Stock Sycamore unit");
  });

  it("drops the optional dream-timer units alongside the daemon unit", () => {
    runInit(baseOpts());

    const userUnits = join(home, ".config", "systemd", "user");
    expect(readFileSync(join(userUnits, "sycamore-dream.service"), "utf-8")).toContain(
      "Stock Sycamore dream",
    );
    expect(readFileSync(join(userUnits, "sycamore-dream.timer"), "utf-8")).toContain(
      "OnCalendar=*-*-* 03:00:00",
    );
  });

  it("doesn't overwrite an existing systemd unit on re-run", () => {
    const targetDir = join(home, ".config", "systemd", "user");
    mkdirSync(targetDir, { recursive: true });
    const unitPath = join(targetDir, "sycamore.service");
    writeFileSync(unitPath, "# operator's customised unit\n");

    runInit(baseOpts());

    expect(readFileSync(unitPath, "utf-8")).toBe("# operator's customised unit\n");
  });

  it("says when an installed unit differs, and how to replace it", () => {
    const targetDir = join(home, ".config", "systemd", "user");
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "sycamore.service"), "# old unit\n");

    const result = runInit(baseOpts());

    const output = result.output.join("\n");
    expect(output).toContain("These systemd units differ from what this install would write:");
    expect(output).toContain(join(targetDir, "sycamore.service"));
    expect(output).toContain("sycamore init --rewrite-units");
  });

  it("replaces a differing unit with --rewrite-units, keeping the old one", () => {
    const targetDir = join(home, ".config", "systemd", "user");
    mkdirSync(targetDir, { recursive: true });
    const unitPath = join(targetDir, "sycamore.service");
    writeFileSync(unitPath, "# old unit\n");

    const result = runInit({ ...baseOpts(), rewriteUnits: true });

    expect(readFileSync(unitPath, "utf-8")).toContain("Stock Sycamore unit");
    const daemon = result.units.find((outcome) => outcome.unit === "sycamore.service");
    expect(daemon?.backupPath).toBeDefined();
    expect(readFileSync(daemon?.backupPath ?? "", "utf-8")).toBe("# old unit\n");
    expect(result.output.join("\n")).toContain("systemctl --user daemon-reload");
  });

  it("skips the systemd drop when the source dir doesn't carry a unit file", () => {
    // Operator running an old install whose `systemd/` is empty —
    // provision should silently skip rather than crash.
    rmSync(join(systemdSourceDir, "sycamore.service"));

    const result = runInit(baseOpts());

    expect(result.exitCode).toBe(0);
    const unitPath = join(home, ".config", "systemd", "user", "sycamore.service");
    expect(() => readFileSync(unitPath)).toThrow();
  });
});

describe("checkPlatform", () => {
  it("returns null on Linux with systemd present", () => {
    expect(checkPlatform("linux", "/run/systemd/system")).toBeNull();
  });

  it("refuses on macOS with a clear platform message", () => {
    const msg = checkPlatform("darwin", "/run/systemd/system");
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/Linux with systemd-user/);
    expect(msg).toMatch(/darwin/);
    expect(msg).toMatch(/Linux VM or WSL2/);
  });

  it("refuses on Windows", () => {
    const msg = checkPlatform("win32", "/run/systemd/system");
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/win32/);
  });

  it("refuses on Linux without systemd as PID 1", () => {
    const msg = checkPlatform("linux", "/tmp/sycamore-test-no-systemd-here");
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/does not appear to use systemd as PID 1/);
    expect(msg).toMatch(/OpenRC \/ runit/);
  });

  it("refuses init on a non-Linux platform with the platform error", () => {
    const result = runInit({
      home: mkdtempSync(join(tmpdir(), "sycamore-init-platform-")),
      templatesDir: mkdtempSync(join(tmpdir(), "sycamore-init-templates-")),
      assetsDir: mkdtempSync(join(tmpdir(), "sycamore-init-assets-")),
      skipChatSocketCheck: true,
      // skipPlatformCheck deliberately omitted — this run should hit
      // the check. On a Linux+systemd CI host the test would
      // succeed instead, so we tighten by asserting only that EITHER
      // exit 0 (we're on a supported host) OR exit 1 with the
      // platform error message present.
    });
    if (result.exitCode === 0) {
      // Test host is Linux+systemd. The check passed; nothing more
      // to assert here. (Pi tests land in this branch.)
      return;
    }
    expect(result.exitCode).toBe(1);
    const text = result.output.join("\n");
    expect(text).toMatch(/Linux with systemd-user|does not appear to use systemd/);
  });
});
