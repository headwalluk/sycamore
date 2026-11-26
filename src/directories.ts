/**
 * Well-known directories.
 *
 * Resolves a set of standard paths to absolute strings at startup so every
 * consumer — LLM system context, tool handlers, task workspace creation,
 * handler loading — works with unambiguous absolute paths. No tildes, no
 * relative segments.
 *
 * Sycamore-specific directories are ensured to exist at boot. Host user
 * directories (Documents, Pictures, etc.) are best-effort: if they don't
 * exist on a headless server, the LLM sees that and adapts.
 *
 * All paths are overridable via `[directories]` in `sycamore.toml`.
 *
 * NOTE: prior to v0.29.2 this directory was called `tools`. Renamed
 * to `helpers` to disambiguate from the first-party Sycamore `Tool`
 * interface (the typed, registered, LLM-facing things in
 * `src/tools/`). Operator-written executables live in `~/helpers/`
 * and are invoked via `shell_exec`; Sycamore tools are a different
 * architectural slot. Pre-rename `[directories].tools` entries in
 * operator TOML files are no longer recognised — migrate to
 * `[directories].helpers` (and likewise rename the on-disk directory
 * if the override used a custom path).
 */

import { homedir } from "node:os";
import { resolve } from "node:path";

// ── Types ─────────────────────────────────────────────────────────

export interface SycamoreDirectories {
  /** Agent user's home directory — resolved absolute. */
  home: string;

  // Sycamore-specific
  /** Agent identity root: SOUL.md, memory, handlers, config. */
  sycamore: string;
  /** Event handler runbook files. */
  handlers: string;
  /** Long-term memory files. */
  memory: string;
  /** Runtime state: DB, sockets, blobs. */
  data: string;
  /**
   * Operator-written helper executables. Invoked via `shell_exec`,
   * documented via memory. Distinct from Sycamore's first-party tools
   * (the typed `Tool` interface in `src/tools/`) — helpers are scripts
   * + binaries the operator provides, tools are the typed capabilities
   * Sycamore itself ships.
   */
  helpers: string;
  /** Contact bio files. */
  addressBook: string;
  /**
   * Root under which program / project workspaces are created
   * (default `~/Projects/`). The agent runs as its own POSIX user, so this
   * is the agent's projects directory — the centre of gravity for its work.
   * Programs run prompts against state that lives here; helpers act on it.
   * Best-effort like the other user directories: created on demand when a
   * workspace is made, not ensured at boot.
   */
  projects: string;
  /**
   * Sycamore's own bundled documentation (XDG data dir,
   * `~/.local/share/sycamore/docs`). Mirrored from the installed package on
   * every daemon start, so it tracks the running version. Read-only to the
   * agent; surfaced via a TOC context block (M45).
   */
  docs: string;

  // Host user directories (best-effort)
  documents: string;
  downloads: string;
  pictures: string;
  music: string;
  videos: string;
}

/** Keys that map to directories the app should ensure exist at boot. */
export const ENSURE_EXIST: readonly (keyof SycamoreDirectories)[] = [
  "sycamore",
  "handlers",
  "memory",
  "data",
  "helpers",
  "addressBook",
];

// ── Resolution ────────────────────────────────────────────────────

/**
 * Expand a path that may start with `~` and resolve it to an absolute path.
 * Handles `~/...`, `~`, and already-absolute paths.
 */
export function expandPath(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return resolve(home, raw.slice(2));
  return resolve(raw);
}

export interface DirectoryOverrides {
  sycamore?: string;
  handlers?: string;
  memory?: string;
  data?: string;
  helpers?: string;
  addressBook?: string;
  docs?: string;
  projects?: string;
  documents?: string;
  downloads?: string;
  pictures?: string;
  music?: string;
  videos?: string;
}

/**
 * Build the full directories object from defaults and optional overrides
 * (from `sycamore.toml`). Every path is resolved to an absolute string.
 *
 * `homeOverride` is provided for tests that don't want to write into the
 * real `homedir()`. Production callers omit it.
 */
export function resolveDirectories(
  overrides: DirectoryOverrides = {},
  homeOverride?: string,
): SycamoreDirectories {
  const home = resolve(homeOverride ?? homedir());

  function dir(key: keyof DirectoryOverrides, fallback: string): string {
    const raw = overrides[key] ?? fallback;
    return expandPath(raw, home);
  }

  const sycamoreRoot = dir("sycamore", "~/.sycamore");

  // Bundled docs live under XDG_DATA_HOME (default ~/.local/share), separate
  // from operator-owned ~/.sycamore. Honour XDG_DATA_HOME only for the real
  // home — a homeOverride (tests) stays self-contained under its temp home.
  // eslint-disable-next-line no-restricted-properties -- XDG_DATA_HOME is an OS convention, not a Sycamore setting
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  const dataHome = !homeOverride && xdgDataHome ? xdgDataHome : `${home}/.local/share`;

  return {
    home,
    sycamore: sycamoreRoot,
    handlers: dir("handlers", `${sycamoreRoot}/handlers`),
    memory: dir("memory", `${sycamoreRoot}/memory`),
    data: dir("data", `${sycamoreRoot}/data`),
    helpers: dir("helpers", "~/helpers"),
    addressBook: dir("addressBook", `${sycamoreRoot}/address-book`),
    docs: dir("docs", `${dataHome}/sycamore/docs`),
    projects: dir("projects", "~/Projects/"),
    documents: dir("documents", "~/Documents"),
    downloads: dir("downloads", "~/Downloads"),
    pictures: dir("pictures", "~/Pictures"),
    music: dir("music", "~/Music"),
    videos: dir("videos", "~/Videos"),
  };
}

/**
 * Bridge the deprecated `[tasks].workspace_root` onto `[directories].projects`.
 *
 * `[directories].projects` always wins; the legacy key only supplies a value
 * when `projects` is unset. Returns the effective overrides plus whether the
 * legacy key was the source, so the composition root can emit a one-time
 * deprecation warning (we never fall back silently — see CLAUDE.md "no silent
 * failures"). Pure so it can be unit-tested without booting the app.
 */
export function applyLegacyProjectsAlias(
  directories: DirectoryOverrides,
  legacyWorkspaceRoot: string | undefined,
): { overrides: DirectoryOverrides; usedLegacy: boolean } {
  const projectsIsSet = directories.projects !== undefined;
  if (projectsIsSet || legacyWorkspaceRoot === undefined) {
    return { overrides: directories, usedLegacy: false };
  }
  return {
    overrides: { ...directories, projects: legacyWorkspaceRoot },
    usedLegacy: true,
  };
}
