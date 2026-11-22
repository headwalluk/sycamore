import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  installUnits,
  renderPathValue,
  renderUnit,
  resolveBinDir,
  SYSTEMD_UNIT_FILES,
  toUnitPath,
  UNIT_STATUS,
  type UnitEnvironment,
} from "../src/systemd-units.js";

/** The real shipped units, so a change to them is tested too. */
const SHIPPED_UNITS_DIR = resolve(__dirname, "..", "systemd");
const SHIPPED_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:%h/.local/bin";

function shipped(unit: string): string {
  return readFileSync(join(SHIPPED_UNITS_DIR, unit), "utf-8");
}

function lineStartingWith(text: string, prefix: string): string | undefined {
  return text.split("\n").find((line) => line.startsWith(prefix));
}

/** The unit's PATH line, quoted or not. */
function pathLine(text: string): string | undefined {
  return text.split("\n").find((line) => /^Environment="?PATH=/.test(line));
}

/** The common install: npm user prefix, NodeSource node in /usr/bin. */
const USER_PREFIX_ENV: UnitEnvironment = {
  home: "/home/zee",
  binDir: "/home/zee/.local/bin",
  nodeDir: "/usr/bin",
};

/** The Podman image: installed as root into /usr/local. */
const SYSTEM_WIDE_ENV: UnitEnvironment = {
  home: "/home/fern",
  binDir: "/usr/local/bin",
  nodeDir: "/usr/local/bin",
};

/** nvm: node under the home directory, outside every shipped PATH entry. */
const NVM_ENV: UnitEnvironment = {
  home: "/home/coop",
  binDir: "/home/coop/.local/bin",
  nodeDir: "/home/coop/.nvm/versions/node/v24.22.3/bin",
};

describe("toUnitPath", () => {
  it("writes a path under the home directory with %h", () => {
    expect(toUnitPath("/home/zee/.local/bin", "/home/zee")).toBe("%h/.local/bin");
  });

  it("leaves a path outside the home directory alone", () => {
    expect(toUnitPath("/usr/local/bin", "/home/zee")).toBe("/usr/local/bin");
  });

  it("doesn't mistake a sibling home for the user's own", () => {
    expect(toUnitPath("/home/zeena/bin", "/home/zee")).toBe("/home/zeena/bin");
  });
});

describe("renderPathValue", () => {
  it("keeps the shipped PATH unchanged when it already covers the install", () => {
    expect(renderPathValue(SHIPPED_PATH, USER_PREFIX_ENV)).toBe(SHIPPED_PATH);
  });

  it("adds an nvm node directory to the end", () => {
    expect(renderPathValue(SHIPPED_PATH, NVM_ENV)).toBe(
      `${SHIPPED_PATH}:%h/.nvm/versions/node/v24.22.3/bin`,
    );
  });

  it("adds a bin directory the shipped PATH leaves out, once", () => {
    const env = { home: "/home/zee", binDir: "/opt/sycamore/bin", nodeDir: "/opt/sycamore/bin" };
    expect(renderPathValue(SHIPPED_PATH, env)).toBe(`${SHIPPED_PATH}:/opt/sycamore/bin`);
  });
});

describe("renderUnit", () => {
  it("renders the shipped units unchanged for the common user-prefix install", () => {
    for (const unit of SYSTEMD_UNIT_FILES) {
      expect(renderUnit(shipped(unit), USER_PREFIX_ENV)).toBe(shipped(unit));
    }
  });

  it("points every service at /usr/local/bin for a system-wide install", () => {
    const daemon = renderUnit(shipped("sycamore.service"), SYSTEM_WIDE_ENV);
    const dream = renderUnit(shipped("sycamore-dream.service"), SYSTEM_WIDE_ENV);
    const housekeeping = renderUnit(shipped("sycamore-housekeeping.service"), SYSTEM_WIDE_ENV);

    expect(lineStartingWith(daemon, "ExecStart=")).toBe("ExecStart=/usr/local/bin/sycamore-daemon");
    expect(lineStartingWith(dream, "ExecStart=")).toBe(
      "ExecStart=/usr/local/bin/sycamore memory dream",
    );
    expect(lineStartingWith(housekeeping, "ExecStart=")).toBe(
      "ExecStart=/usr/local/bin/sycamore housekeeping",
    );
  });

  it("puts an nvm node directory on every service's PATH", () => {
    for (const unit of SYSTEMD_UNIT_FILES.filter((name) => name.endsWith(".service"))) {
      const pathLine = lineStartingWith(renderUnit(shipped(unit), NVM_ENV), "Environment=PATH=");
      expect(pathLine).toContain("%h/.nvm/versions/node/v24.22.3/bin");
    }
  });

  it("quotes a program path with a space, and doubles a literal percent sign", () => {
    const env: UnitEnvironment = {
      home: "/home/sam",
      binDir: "/opt/Sycamore 100%/bin",
      nodeDir: "/usr/bin",
    };

    const daemon = renderUnit(shipped("sycamore.service"), env);
    const dream = renderUnit(shipped("sycamore-dream.service"), env);

    expect(lineStartingWith(daemon, "ExecStart=")).toBe(
      'ExecStart="/opt/Sycamore 100%%/bin/sycamore-daemon"',
    );
    // Only the program is quoted; the arguments stay separate words.
    expect(lineStartingWith(dream, "ExecStart=")).toBe(
      'ExecStart="/opt/Sycamore 100%%/bin/sycamore" memory dream',
    );
    expect(pathLine(daemon)).toBe(`Environment="PATH=${SHIPPED_PATH}:/opt/Sycamore 100%%/bin"`);
  });

  it("keeps %h for a home directory path with a space in it", () => {
    const env: UnitEnvironment = {
      home: "/home/sam",
      binDir: "/home/sam/my tools/bin",
      nodeDir: "/usr/bin",
    };

    const daemon = renderUnit(shipped("sycamore.service"), env);

    expect(lineStartingWith(daemon, "ExecStart=")).toBe(
      'ExecStart="%h/my tools/bin/sycamore-daemon"',
    );
  });

  it("writes a dollar sign in the program path as it is", () => {
    // systemd expands $NAME in arguments, not in the executable's own path.
    const env: UnitEnvironment = {
      home: "/home/sam",
      binDir: "/opt/$app/bin",
      nodeDir: "/usr/bin",
    };

    const daemon = renderUnit(shipped("sycamore.service"), env);

    expect(lineStartingWith(daemon, "ExecStart=")).toBe("ExecStart=/opt/$app/bin/sycamore-daemon");
  });

  it("escapes a quote and a backslash in a node directory on the PATH", () => {
    const env: UnitEnvironment = {
      home: "/home/sam",
      binDir: "/usr/local/bin",
      nodeDir: '/opt/node "lts"\\24/bin',
    };

    const daemon = renderUnit(shipped("sycamore.service"), env);

    expect(pathLine(daemon)).toBe(
      // /usr/local/bin is already on the shipped PATH, so only node's directory is added.
      `Environment="PATH=${SHIPPED_PATH}:/opt/node \\"lts\\"\\\\24/bin"`,
    );
  });

  it.each([
    ['/opt/sam "x"/bin', "a quote"],
    ["/opt/sam's/bin", "a single quote"],
    ["/opt/back\\slash/bin", "a backslash"],
    ["/opt/tab\there/bin", "a tab"],
  ])("refuses a bin directory systemd won't run programs from (%s, %s)", (binDir) => {
    const env: UnitEnvironment = { home: "/home/sam", binDir, nodeDir: "/usr/bin" };

    expect(() => renderUnit(shipped("sycamore.service"), env)).toThrow(
      /systemd won't run a program/,
    );
  });

  it("refuses a directory with a line break or a colon, which no unit can hold", () => {
    const withLineBreak: UnitEnvironment = {
      home: "/home/sam",
      binDir: "/usr/local/bin",
      nodeDir: "/opt/a\nb",
    };
    const withColon: UnitEnvironment = {
      home: "/home/sam",
      binDir: "/usr/local/bin",
      nodeDir: "/opt/a:b",
    };

    expect(() => renderUnit(shipped("sycamore.service"), withLineBreak)).toThrow(/line break/);
    expect(() => renderUnit(shipped("sycamore.service"), withColon)).toThrow(/contains ":"/);
  });

  it("leaves the timers exactly as shipped", () => {
    for (const unit of SYSTEMD_UNIT_FILES.filter((name) => name.endsWith(".timer"))) {
      expect(renderUnit(shipped(unit), SYSTEM_WIDE_ENV)).toBe(shipped(unit));
    }
  });

  it("finds an ExecStart and a PATH line in every shipped service", () => {
    // If someone rewrites a shipped service so these lines no longer
    // match, rendering would silently do nothing. Catch that here.
    for (const unit of SYSTEMD_UNIT_FILES.filter((name) => name.endsWith(".service"))) {
      const text = shipped(unit);
      expect(lineStartingWith(text, "ExecStart=%h/.local/bin/"), unit).toBeDefined();
      expect(lineStartingWith(text, "Environment=PATH="), unit).toBeDefined();
    }
  });
});

describe("resolveBinDir", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-bindir-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function makeCommands(dir: string, commands: string[]): void {
    mkdirSync(dir, { recursive: true });
    for (const command of commands) {
      writeFileSync(join(dir, command), "#!/bin/sh\n");
      chmodSync(join(dir, command), 0o755);
    }
  }

  it("uses the directory the command was run from when it holds both commands", () => {
    const prefixBin = join(root, "prefix", "bin");
    makeCommands(prefixBin, ["sycamore", "sycamore-daemon"]);

    expect(resolveBinDir(join(prefixBin, "sycamore"), join(root, "pkg"))).toBe(prefixBin);
  });

  it("falls back to the package's bin/ when the run directory lacks the daemon", () => {
    const strayDir = join(root, "stray");
    makeCommands(strayDir, ["sycamore"]);

    expect(resolveBinDir(join(strayDir, "sycamore"), join(root, "pkg"))).toBe(
      join(root, "pkg", "bin"),
    );
  });

  it("falls back to the package's bin/ when there's no run path", () => {
    expect(resolveBinDir(undefined, join(root, "pkg"))).toBe(join(root, "pkg", "bin"));
  });
});

describe("installUnits", () => {
  let root: string;
  let targetDir: string;
  const fixedNow = new Date(2026, 10, 17, 21, 30, 5);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sycamore-units-"));
    targetDir = join(root, "home", ".config", "systemd", "user");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function install(rewrite: boolean): ReturnType<typeof installUnits> {
    return installUnits({
      sourceDir: SHIPPED_UNITS_DIR,
      targetDir,
      env: SYSTEM_WIDE_ENV,
      rewrite,
      now: fixedNow,
    });
  }

  it("writes every unit, rendered, into an empty target", () => {
    const outcomes = install(false);

    expect(outcomes.map((outcome) => outcome.status)).toEqual(
      SYSTEMD_UNIT_FILES.map(() => UNIT_STATUS.written),
    );
    const daemon = readFileSync(join(targetDir, "sycamore.service"), "utf-8");
    expect(lineStartingWith(daemon, "ExecStart=")).toBe("ExecStart=/usr/local/bin/sycamore-daemon");
  });

  it("reports every unit current on a second run", () => {
    install(false);

    const outcomes = install(false);

    expect(outcomes.every((outcome) => outcome.status === UNIT_STATUS.current)).toBe(true);
  });

  it("reports a unit that differs and leaves it alone without rewrite", () => {
    install(false);
    const daemonPath = join(targetDir, "sycamore.service");
    writeFileSync(daemonPath, "# operator's hand-edited unit\n");

    const outcomes = install(false);

    const daemon = outcomes.find((outcome) => outcome.unit === "sycamore.service");
    expect(daemon?.status).toBe(UNIT_STATUS.differs);
    expect(readFileSync(daemonPath, "utf-8")).toBe("# operator's hand-edited unit\n");
  });

  it("rewrites a differing unit and keeps a dated copy of the old one", () => {
    install(false);
    const daemonPath = join(targetDir, "sycamore.service");
    writeFileSync(daemonPath, "# old unit\n");

    const outcomes = install(true);

    const daemon = outcomes.find((outcome) => outcome.unit === "sycamore.service");
    expect(daemon?.status).toBe(UNIT_STATUS.rewritten);
    expect(daemon?.backupPath).toBe(`${daemonPath}.20261117-213005.bak`);
    expect(readFileSync(`${daemonPath}.20261117-213005.bak`, "utf-8")).toBe("# old unit\n");
    expect(readFileSync(daemonPath, "utf-8")).toContain("ExecStart=/usr/local/bin/sycamore-daemon");
  });

  it("touches nothing when rewrite is on but every unit is current", () => {
    install(false);

    install(true);

    const backups = readdirSync(targetDir).filter((name) => name.endsWith(".bak"));
    expect(backups).toEqual([]);
  });

  it("reports a missing template rather than failing", () => {
    const sourceDir = join(root, "partial-systemd");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, "sycamore.service"), shipped("sycamore.service"));

    const outcomes = installUnits({
      sourceDir,
      targetDir,
      env: SYSTEM_WIDE_ENV,
      rewrite: false,
    });

    expect(outcomes[0]?.status).toBe(UNIT_STATUS.written);
    expect(outcomes.slice(1).every((outcome) => outcome.status === UNIT_STATUS.noTemplate)).toBe(
      true,
    );
    expect(existsSync(join(targetDir, "sycamore-dream.timer"))).toBe(false);
  });
});
