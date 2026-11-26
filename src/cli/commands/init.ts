/**
 * `sycamore init` — first-run provisioning command.
 *
 * Walks an operator from "fresh user account on a Linux box" to
 * "everything except API keys and database state ready to start." The
 * daemon's startup path assumes an initialised `~/.sycamore/`; init
 * is what produces that state, idempotently.
 *
 * What init does:
 *
 *   1. Preflight — refuses to proceed if any of these aren't right:
 *      - Node ≥ 22 (matches `package.json` engines).
 *      - `$HOME` is set and writable.
 *      - `~/.sycamore/` either doesn't exist, or exists at mode 0700
 *        owned by the running user.
 *      - `/var/sycamore/` exists, is writable, and the user is in
 *        the `sycamore` POSIX group. (Skippable via `skipChatSocketCheck`
 *        for tests; production callers always run it.)
 *   2. Create `~/.sycamore/` at mode 0700 if missing.
 *   3. Call `provision()` to drop SOUL.md, SAFETY.md, sycamore.toml,
 *      memory templates, and the stock avatar — only the ones that
 *      don't already exist.
 *   4. Install the systemd user units, rendered for the install init is
 *      running from (`src/systemd-units.ts`). An installed unit that
 *      differs is reported, and replaced only with `--rewrite-units`.
 *   5. Print a "next steps" block walking the operator through the
 *      manual bits init can't do (TOML edit, db migrate, principal
 *      create, contact create + add-id + link-principal, systemctl
 *      enable, loginctl linger, optional dream timer).
 *
 * What init deliberately does NOT do:
 *
 *   - Run database migrations (`sycamore db migrate` is a separate
 *     explicit step).
 *   - Create principals (trust data — explicit command).
 *   - Prompt for API keys (operator edits sycamore.toml).
 *   - Start the service (`systemctl --user enable --now sycamore`
 *     belongs to the operator).
 *   - Set up `/var/sycamore/` (needs sudo, runs from a non-agent
 *     account).
 *   - Enable systemd-user linger (also sudo, also non-agent account).
 *
 * Deliberately imports nothing that pulls `src/config/index.ts` along.
 * `sycamore init` is the FIRST thing an operator runs — config can't
 * load until init has produced its inputs.
 */

import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CHAT_SOCKET, PROJECT } from "../../constants.js";
import { ENSURE_EXIST, resolveDirectories } from "../../directories.js";
import { provision, type ProvisionResult } from "../../provision.js";
import { preflightChatSocketDir } from "../../socket/preflight.js";
import { installUnits, resolveBinDir, UNIT_STATUS, type UnitOutcome } from "../../systemd-units.js";
import { errnoCode, rethrowUnlessErrno } from "../../lib/expected-errors.js";

/** Minimum Node major version. Mirrors `package.json` `engines.node`. */
const MIN_NODE_MAJOR = 22;

/** Mode the operator's `~/.sycamore/` must have if it already exists. */
const SYCAMORE_DIR_MODE = 0o700;

/**
 * Canonical "systemd is PID 1" probe. The directory only exists at
 * runtime when systemd is the active init system; OpenRC, runit, and
 * launchd hosts won't have it. Exposed as a constant so tests can
 * point the check at a different path.
 */
const SYSTEMD_RUN_DIR = "/run/systemd/system";

export interface InitOptions {
  /**
   * Skip interactive prompts. Reserved for future use — init is
   * currently non-interactive, so the flag is accepted but has no
   * effect yet. Passing `--yes` keeps scripted installs forward-
   * compatible when prompts do land.
   */
  yes?: boolean;
  /**
   * Override the home directory. Defaults to `os.homedir()`. Tests
   * pass a temp dir; production code leaves this undefined.
   */
  home?: string;
  /**
   * Override the templates directory. Defaults to the `templates/`
   * folder resolved relative to this module's compiled location.
   */
  templatesDir?: string;
  /**
   * Override the assets directory. Defaults to `assets/` next to
   * `templates/`.
   */
  assetsDir?: string;
  /**
   * Override the source directory for the systemd unit template.
   * Defaults to `systemd/` in the project root.
   */
  systemdSourceDir?: string;
  /**
   * Override the target directory for the systemd user unit.
   * Defaults to `<home>/.config/systemd/user/`. Operators with a
   * non-standard `XDG_CONFIG_HOME` can pass this explicitly.
   */
  systemdTargetDir?: string;
  /**
   * Replace installed systemd units that differ from what init would
   * write, keeping a dated copy of each (`--rewrite-units`).
   */
  rewriteUnits?: boolean;
  /**
   * The path the `sycamore` command was run as. Defaults to
   * `process.argv[1]`; the units run Sycamore from its directory.
   */
  invokedPath?: string;
  /**
   * The directory of the `node` running init. Defaults to the directory
   * of `process.execPath`; the units put it on `PATH`.
   */
  nodeDir?: string;
  /**
   * Skip the production-only `/var/sycamore/` group-membership check.
   * Tests pass `true`; production callers leave it undefined / false.
   */
  skipChatSocketCheck?: boolean;
  /**
   * Skip the OS / init-system platform check. Tests pass `true` so
   * the suite passes on macOS dev workstations and minimal CI
   * containers. Production callers leave it undefined / false.
   */
  skipPlatformCheck?: boolean;
}

export interface InitResult {
  /** Exit code. 0 on success, non-zero on refused preflight. */
  exitCode: number;
  /** Human-readable lines emitted to stdout (success) or stderr (failure). */
  output: string[];
  /** Provisioning summary when init succeeded; null on preflight failure. */
  provision: ProvisionResult | null;
  /** One outcome per systemd unit when init succeeded; empty on preflight failure. */
  units: UnitOutcome[];
}

/**
 * Run the init command. Pure-ish — does write to disk but does not
 * print to stdout/stderr; the caller decides how to surface the
 * `output` strings. This makes the function trivial to test.
 */
export function runInit(opts: InitOptions = {}): InitResult {
  const home = opts.home ?? homedir();
  const sycamoreDir = `${home}/.sycamore`;

  const templatesDir = opts.templatesDir ?? defaultTemplatesDir();
  const assetsDir = opts.assetsDir ?? defaultAssetsDir();
  const systemdSourceDir = opts.systemdSourceDir ?? defaultSystemdSourceDir();
  const systemdTargetDir = opts.systemdTargetDir ?? `${home}/.config/systemd/user`;

  // ── Preflight ────────────────────────────────────────────────────
  const errors: string[] = [];

  if (!opts.skipPlatformCheck) {
    const platformError = checkPlatform();
    if (platformError) errors.push(platformError);
  }

  const nodeError = checkNodeVersion();
  if (nodeError) errors.push(nodeError);

  const homeError = checkHomeWritable(home);
  if (homeError) errors.push(homeError);

  const dirError = checkSycamoreDir(sycamoreDir);
  if (dirError) errors.push(dirError);

  if (!opts.skipChatSocketCheck) {
    try {
      preflightChatSocketDir(CHAT_SOCKET.DIR_PROD, process.getgroups?.() ?? []);
    } catch (err) {
      errors.push((err as Error).message);
    }
  }

  if (errors.length > 0) {
    const lines: string[] = [];
    lines.push(`sycamore init: refusing to proceed.`);
    lines.push("");
    for (const error of errors) {
      lines.push(error);
      lines.push("");
    }
    return { exitCode: 1, output: lines, provision: null, units: [] };
  }

  // ── Provision ────────────────────────────────────────────────────
  mkdirSync(sycamoreDir, { recursive: true });
  // mkdirSync's `mode` option is honoured inconsistently across kernels
  // and umasks, so always chmod after to lock in 0700.
  chmodSync(sycamoreDir, SYCAMORE_DIR_MODE);

  const memoryDir = `${sycamoreDir}/memory`;
  const result = provision({
    templatesDir,
    assetsDir,
    sycamoreDir,
    memoryDir,
  });

  const units = installUnits({
    sourceDir: systemdSourceDir,
    targetDir: systemdTargetDir,
    env: {
      home,
      binDir: resolveBinDir(opts.invokedPath ?? process.argv[1], projectRoot()),
      nodeDir: opts.nodeDir ?? dirname(process.execPath),
    },
    rewrite: opts.rewriteUnits ?? false,
  });

  // Mirror the daemon's startup ENSURE_EXIST loop so the operator can
  // run `sycamore db migrate`, `sycamore secret set`, etc. straight
  // after init without first having to boot the daemon. Uses default
  // paths only — operators with `[directories]` overrides in TOML
  // get those directories created on the next daemon start, which
  // runs the same loop with the loaded TOML applied.
  const directories = resolveDirectories({}, home);
  for (const key of ENSURE_EXIST) {
    mkdirSync(directories[key], { recursive: true });
  }

  // Belt and braces: even if sycamore.toml was created on a previous
  // run, re-assert 0600 here so init recovers from a broken state
  // (e.g. an operator chmod'd it 0644 by accident, then ran init to
  // reset). The daemon's startup gate would refuse the same file —
  // init silently fixes it.
  const tomlPath = `${sycamoreDir}/sycamore.toml`;
  try {
    chmodSync(tomlPath, 0o600);
  } catch (error) {
    // Missing TOML means the source template was missing too; the
    // provision step would have skipped it. Not init's job to error.
    rethrowUnlessErrno(error, "ENOENT");
  }

  // ── Summary + next steps ─────────────────────────────────────────
  const lines = renderSummary({
    sycamoreDir,
    templatesDir,
    provisioned: result,
    units,
  });

  return { exitCode: 0, output: lines, provision: result, units };
}

// ── Preflight checks ───────────────────────────────────────────────

/**
 * Refuse on platforms Sycamore v1.0 doesn't support. macOS / Windows
 * operators are pointed at the Linux-VM / WSL2 fallback in the
 * planning doc; Linux hosts without systemd as PID 1 are pointed at
 * the same place (no documented v1.0 service-manager story for
 * OpenRC, runit, etc.).
 *
 * Inputs are exposed for testability — production callers use the
 * defaults (current `process.platform` and `/run/systemd/system`).
 */
export function checkPlatform(
  platform: NodeJS.Platform = process.platform,
  systemdRunDir: string = SYSTEMD_RUN_DIR,
): string | null {
  if (platform !== "linux") {
    return (
      `Sycamore v1.0 targets Linux with systemd-user. ` +
      `Detected platform: ${platform}.\n` +
      `macOS / Windows operators: run Sycamore inside a Linux VM or WSL2.`
    );
  }
  if (!existsSync(systemdRunDir)) {
    return (
      `This Linux host does not appear to use systemd as PID 1 ` +
      `(${systemdRunDir} is missing). Sycamore v1.0's documented ` +
      `persistence mechanism is a systemd-user service; supporting ` +
      `OpenRC / runit / other init systems is out of scope.`
    );
  }
  return null;
}

function checkNodeVersion(): string | null {
  const match = /v(\d+)\./.exec(process.version);
  const major = match ? Number(match[1]) : NaN;
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
    return (
      `Node ${MIN_NODE_MAJOR} or newer is required. Current: ${process.version}.\n` +
      `Install via NodeSource (recommended) or nvm. See docs/installation.md.`
    );
  }
  return null;
}

function checkHomeWritable(home: string): string | null {
  if (!home) return "$HOME is not set. Cannot proceed.";
  try {
    accessSync(home, fsConstants.W_OK);
  } catch (error) {
    return `Home directory (${home}) is not writable (${errnoCode(error) ?? String(error)}).`;
  }
  return null;
}

function checkSycamoreDir(path: string): string | null {
  let stats;
  try {
    stats = statSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    return `Cannot stat ${path}: ${(err as Error).message}`;
  }

  if (!stats.isDirectory()) {
    return `${path} exists but is not a directory.`;
  }

  if (typeof process.getuid === "function") {
    const myUid = process.getuid();
    if (stats.uid !== myUid) {
      return (
        `${path} is owned by uid ${stats.uid}, but this command is running as uid ${myUid}.\n` +
        `Init expects the directory to belong to the current user.`
      );
    }
  }

  const perms = stats.mode & 0o777;
  if (perms !== SYCAMORE_DIR_MODE) {
    const want = SYCAMORE_DIR_MODE.toString(8).padStart(4, "0");
    const got = perms.toString(8).padStart(4, "0");
    return `${path} has mode 0${got}, expected 0${want}.\n` + `Fix: chmod 0${want} ${path}`;
  }

  return null;
}

// ── Path defaults ──────────────────────────────────────────────────

/**
 * Resolve the project root from this module's location. Works for
 * both the TS source path (`src/cli/commands/init.ts`, three levels
 * above the package root) and the compiled JS path
 * (`dist/cli/commands/init.js`, also three levels above).
 */
function projectRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function defaultTemplatesDir(): string {
  return resolve(projectRoot(), "templates");
}

function defaultAssetsDir(): string {
  return resolve(projectRoot(), "assets");
}

function defaultSystemdSourceDir(): string {
  return resolve(projectRoot(), "systemd");
}

// ── Output ─────────────────────────────────────────────────────────

interface SummaryInput {
  sycamoreDir: string;
  templatesDir: string;
  provisioned: ProvisionResult;
  units: UnitOutcome[];
}

/** The daydream prompt the suggested reflections program reads its notes with. */
const REFLECT_PROMPT_FILE = "daydreams/daydream-reflect.md";

function renderSummary(input: SummaryInput): string[] {
  const lines: string[] = [];
  const { sycamoreDir, templatesDir, provisioned, units } = input;

  const unitPaths = (status: string): string[] =>
    units.filter((outcome) => outcome.status === status).map((outcome) => outcome.path);
  const written = [...provisioned.written, ...unitPaths(UNIT_STATUS.written)];
  const skipped = [...provisioned.skipped, ...unitPaths(UNIT_STATUS.current)];
  const rewritten = units.filter((outcome) => outcome.status === UNIT_STATUS.rewritten);
  const differing = unitPaths(UNIT_STATUS.differs);

  lines.push("");
  lines.push(`Sycamore v${PROJECT.VERSION} — initialised at ${sycamoreDir}`);
  lines.push("");

  if (written.length > 0) {
    lines.push("Wrote:");
    for (const path of written) lines.push(`  ${path}`);
    lines.push("");
  }

  if (skipped.length > 0) {
    lines.push("Already in place (skipped):");
    for (const path of skipped) lines.push(`  ${path}`);
    lines.push("");
  }

  if (rewritten.length > 0) {
    lines.push("Rewrote these systemd units (the old file is kept beside each):");
    for (const outcome of rewritten) lines.push(`  ${outcome.path}  (was ${outcome.backupPath})`);
    lines.push("  Load them with: systemctl --user daemon-reload");
    lines.push("");
  }

  if (differing.length > 0) {
    lines.push("These systemd units differ from what this install would write:");
    for (const path of differing) lines.push(`  ${path}`);
    lines.push("  They may point at an old install, or miss a directory on PATH.");
    lines.push("  To replace them (keeping a copy of each): sycamore init --rewrite-units");
    lines.push("  Keep your own changes in a drop-in (systemctl --user edit <unit>),");
    lines.push("  which a rewrite leaves alone.");
    lines.push("");
  }

  lines.push("Next steps:");
  lines.push("");
  lines.push(
    "  1. Add at least one provider API key. Run this, paste the key, press Enter, then Ctrl-D:",
  );
  lines.push("     cat | sycamore provider set-key anthropic     (or openrouter)");
  lines.push(`     Or edit ${sycamoreDir}/sycamore.toml by hand: look for`);
  lines.push("     [providers.anthropic], [providers.openrouter], or declare a local provider.");
  lines.push("");
  lines.push("  2. Run database migrations:");
  lines.push("     sycamore db migrate");
  lines.push("");
  lines.push("  3. Create your operator principal. It also creates your contact, already");
  lines.push("     linked, and prints the contact's slug:");
  lines.push('     sycamore principal create --name "Your Name"');
  lines.push("");
  lines.push("  4. Attach your identifiers to that contact:");
  lines.push(
    "     sycamore contact add-id <slug> --kind posix_login --value <your-login> --primary --gateway",
  );
  lines.push("");
  lines.push("  5. Give the inner monologue a program to read the agent's notes with:");
  lines.push("     sycamore program create --name reflections --daydream \\");
  lines.push("       --conversation-mode monologue \\");
  lines.push(`       --prompt-file ${join(templatesDir, REFLECT_PROMPT_FILE)}`);
  lines.push("");
  lines.push("  6. Start the daemon:");
  lines.push("     systemctl --user enable --now sycamore");
  lines.push("");
  lines.push("  7. From an account with sudo, enable linger so the daemon survives logout:");
  lines.push("     sudo loginctl enable-linger $USER");
  lines.push("");
  lines.push("  8. (Optional) Schedule periodic memory consolidation (`dream`):");
  lines.push("     systemctl --user enable --now sycamore-dream.timer");
  lines.push("     # Default: 03:00 local time, daily. Override with a drop-in if you prefer.");
  lines.push("");

  return lines;
}
