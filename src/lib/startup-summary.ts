/**
 * Startup diagnostic summary renderer.
 *
 * Pure function: takes config, tool state, and directories, returns a plain
 * string. No control characters, no ANSI colours — renders identically
 * whether output goes to a terminal or a log file.
 *
 * Each milestone adds its own section as it lands (providers in M4,
 * socket in M11, gateways in M16, etc.).
 */

import type { SycamoreConfig } from "../config/index.js";
import type { SycamoreDirectories } from "../directories.js";
import { PROJECT } from "../constants.js";

const SEPARATOR = "────────────────────────────────────────────────────";

export interface ToolSummaryEntry {
  name: string;
  enabled: boolean;
}

export interface MemorySummary {
  strategyName: string;
  strategyDescription: string;
}

export interface ProviderSummaryEntry {
  name: string;
  status: "configured" | "not configured";
}

export interface AliasSummaryEntry {
  name: string;
  target: string;
}

export interface SecretsSummary {
  state: "not-configured" | "incomplete" | "ready";
  /** Filesystem path of the encrypted store; set only when state === "ready". */
  path?: string;
}

/**
 * Shape of the helpers banner section. Populated by the one-shot
 * scan in `src/app.ts` at startup. Per-request scans (via
 * `appendHelperBlocks` in the flow request-builders) don't feed this
 * — the banner is a one-time snapshot of "what the operator's
 * helpers root looked like at boot."
 */
export interface HelpersSummary {
  /** Number of helpers that parsed cleanly with required fields. */
  loaded: number;
  /** Number of subdirectories the scanner visited but couldn't make a helper from. */
  skipped: number;
  /** Absolute path to the helpers root (for operator orientation). */
  root: string;
  /**
   * Wall-clock duration of the startup scan in milliseconds. Surfaces
   * in the banner alongside the loaded count so operators have direct
   * evidence on whether M31.2 (mtime-based in-memory cache) is worth
   * adding for their corpus size.
   */
  scanDurationMs: number;
}

export interface StartupSummaryInput {
  config: SycamoreConfig;
  tools: ToolSummaryEntry[];
  directories: SycamoreDirectories;
  memory: MemorySummary;
  providers: ProviderSummaryEntry[];
  aliases: AliasSummaryEntry[];
  secrets: SecretsSummary;
  helpers: HelpersSummary;
  tomlPath: string;
  /** Resolved path of the chat socket clients (CLI, TUI) connect to. */
  socketPath: string;
}

/**
 * Render a millisecond duration as a human-friendly string. Sub-second
 * times print as integer ms; longer scans print as Xs.Ys to keep the
 * banner one-line-per-stat.
 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function dbSummary(config: SycamoreConfig): string {
  const client = config.db.client;
  if (client === "better-sqlite3") {
    const conn = config.db.connection as { filename: string };
    return `sqlite (${conn.filename})`;
  }
  // pg or mysql2: show the client name but not the connection string (may contain credentials).
  return client;
}

function httpSummary(config: SycamoreConfig): string {
  if (!config.http.enabled) return "off";
  return `http://${config.http.host}:${config.http.port}`;
}

export function renderStartupSummary(input: StartupSummaryInput): string {
  const {
    config,
    tools,
    directories,
    memory,
    providers,
    aliases,
    secrets,
    helpers,
    tomlPath,
    socketPath,
  } = input;
  const lines: string[] = [];

  // Header
  lines.push("");
  lines.push(`--- Sycamore v${PROJECT.VERSION} ${SEPARATOR.slice(0, 30)}`);
  lines.push("");

  // Core config
  const labelWidth = 14;
  const pad = (label: string): string => label.padEnd(labelWidth);

  lines.push(`${pad("Environment")} ${config.env}`);
  lines.push(`${pad("Log level")} ${config.log.level}`);
  lines.push(`${pad("Database")} ${dbSummary(config)}`);
  lines.push(`${pad("HTTP")} ${httpSummary(config)}`);
  lines.push(`${pad("Chat socket")} ${socketPath}`);
  lines.push(`${pad("Config")} ${tomlPath}`);
  lines.push(`${pad("Memory")} ${memory.strategyName}`);

  // Directories section
  lines.push("");
  lines.push("Directories");
  const dirLabel = 14;
  const padDir = (label: string): string => label.padEnd(dirLabel);
  lines.push(`  ${padDir("sycamore")} ${directories.sycamore}`);
  lines.push(`  ${padDir("helpers")} ${directories.helpers}`);
  lines.push(`  ${padDir("data")} ${directories.data}`);
  lines.push(`  ${padDir("handlers")} ${directories.handlers}`);
  lines.push(`  ${padDir("memory")} ${directories.memory}`);
  lines.push(`  ${padDir("address-book")} ${directories.addressBook}`);

  // Providers section
  if (providers.length > 0) {
    lines.push("");
    lines.push("Providers");
    for (const p of providers) {
      lines.push(`  ${p.name.padEnd(20)} ${p.status}`);
    }
  }

  // Secrets section — always shown so operators can see at a glance
  // whether the secrets tools are available or whether they've
  // forgotten to set [secrets] passphrase.
  lines.push("");
  lines.push("Secrets");
  switch (secrets.state) {
    case "ready":
      lines.push(`  state                ready`);
      if (secrets.path) lines.push(`  path                 ${secrets.path}`);
      break;
    case "incomplete":
      lines.push(`  state                incomplete`);
      lines.push(`  hint                 [secrets] configured but passphrase unset`);
      break;
    case "not-configured":
      lines.push(`  state                not configured`);
      lines.push(`  hint                 set [secrets] passphrase in sycamore.toml to enable`);
      break;
  }

  // Helpers section — always shown so operators can confirm that the
  // helpers layer is consuming what it should be. Compact: a count
  // (with scan duration) plus (when nonzero) a skipped count, plus
  // the root path. We deliberately don't enumerate helpers
  // individually — even at 100+ helpers the banner stays scannable.
  lines.push("");
  lines.push("Helpers");
  if (helpers.loaded === 0 && helpers.skipped === 0) {
    lines.push(`  state                no helpers loaded`);
    lines.push(`  hint                 drop a helper directory under ${helpers.root}`);
  } else {
    lines.push(
      `  loaded               ${helpers.loaded} (scanned in ${formatDuration(helpers.scanDurationMs)})`,
    );
    if (helpers.skipped > 0) {
      lines.push(
        `  skipped              ${helpers.skipped} (set [log] level = "debug" for per-helper reasons)`,
      );
    }
    lines.push(`  root                 ${helpers.root}`);
  }

  // Daydream section (M50.2): confirms the periods parsed as intended. Just
  // the windows; each period's idle time and gap are in the "timer on" log.
  lines.push("");
  lines.push("Daydream");
  if (!config.daydream.enabled) {
    lines.push(`  state                off`);
  } else {
    const windows = config.daydream.periods.map((period) => period.windowText).join(", ");
    lines.push(`  state                on`);
    lines.push(`  periods              ${windows}`);
  }

  // Aliases section
  if (aliases.length > 0) {
    lines.push("");
    lines.push("Model aliases");
    for (const a of aliases) {
      lines.push(`  ${a.name.padEnd(20)} ${a.target}`);
    }
  }

  // Tools section
  if (tools.length > 0) {
    const enabledCount = tools.filter((t) => t.enabled).length;
    lines.push("");
    lines.push(`Tools (${enabledCount} of ${tools.length} enabled)`);

    for (const tool of tools) {
      const status = tool.enabled ? "enabled" : "disabled";
      lines.push(`  ${tool.name.padEnd(20)} ${status}`);
    }
  }

  // Footer
  lines.push("");
  lines.push(SEPARATOR);
  lines.push("");

  return lines.join("\n");
}
