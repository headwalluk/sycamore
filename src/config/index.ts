/**
 * Sycamore configuration module.
 *
 * Reads `~/.sycamore/sycamore.toml` — the operator's single config
 * surface — and turns it into a typed `SycamoreConfig` object the
 * rest of the codebase imports as `config`.
 *
 * The only env vars this module touches are OS / Node conventions:
 *
 *   - `NODE_ENV`       — Node's standard "development" / "production" / "test"
 *                        flag, set explicitly by `npm run dev` and the
 *                        packaged systemd unit. Unset means production.
 *   - `LANG`           — POSIX locale env var, parsed for the host-OS rung
 *                        of the locale resolution chain.
 *
 * Sycamore-specific config (HTTP binding, DB, providers + API keys,
 * logging, secrets backend, …) lives in TOML. There is no `.env` and
 * no `dotenv` dependency — the chunk-2 transition retired both.
 *
 * The parsing logic lives in `./parsers.ts` as a set of pure functions,
 * so that tests can exercise it without triggering this module's
 * top-level TOML load.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  assertTomlPermissions,
  getProviderApiKey,
  loadTomlConfig,
  resolveDaydreamPeriods,
  EMPTY_TOML_CONFIG,
} from "./toml.js";
import { buildDbConnection, parseNodeEnv, type DbConnection } from "./parsers.js";
import { findConfigSecrets, type ConfigSecret } from "./secret-values.js";
import { assertRsyncAvailable, resolveBackupConfig, type ResolvedBackupConfig } from "./backup.js";
import {
  ACTIVITY_DEFAULTS,
  ATTACHMENTS_DEFAULTS,
  COMPONENTS_DEFAULTS,
  CONTEXT_TOC_DEFAULTS,
  DEFAULT_MEMORY_STRATEGY,
  DEFAULTS,
  HOUSEKEEPING_DEFAULTS,
  MESSAGE_TIME_DEFAULTS,
  MONOLOGUE_DEFAULTS,
  DAYDREAM_DEFAULTS,
  FORMS_DEFAULTS,
  UPLOADS_DEFAULTS,
  VAULT_DEFAULTS,
  type DbClient,
  type LogLevel,
  type NodeEnvironment,
  type UploadScanner,
} from "../constants.js";
import type { DaydreamPeriod } from "../daydream/window.js";
import { applyLegacyProjectsAlias, expandPath, resolveDirectories } from "../directories.js";
import { parseLangString } from "../locale/index.js";
import { resolveAvatarPath } from "../profile/avatar.js";

// Tests are hermetic: do not read the operator's `~/.sycamore/sycamore.toml`
// when running under vitest. Without this gate, importing any module that
// transitively pulls in `config` would couple every test run to whatever
// happens to be in the operator's live TOML — including parse errors mid-
// edit. Tests that need TOML behaviour exercise it via `parseTomlConfig`
// or `loadTomlConfig` directly with fixture paths.
const nodeEnv = parseNodeEnv(process.env.NODE_ENV);
const preliminaryDirs = resolveDirectories();
const tomlPath = `${preliminaryDirs.sycamore}/sycamore.toml`;
let toml;
if (nodeEnv === "test") {
  toml = EMPTY_TOML_CONFIG;
} else {
  // Refuse to proceed if the operator's TOML exists with looser
  // perms than 0600/0400 — a misconfigured TOML containing API keys
  // shouldn't be readable by other users on the host.
  assertTomlPermissions(tomlPath);
  toml = loadTomlConfig(tomlPath);
}

export interface SycamoreConfig {
  env: NodeEnvironment;
  http: {
    /** Whether the HTTP listener is bound. Off by default. */
    enabled: boolean;
    host: string;
    port: number;
  };
  db: {
    client: DbClient;
    connection: DbConnection;
  };
  log: {
    level: LogLevel;
  };
  tools: {
    enabled: string[];
  };
  memory: {
    strategy: string;
  };
  providers: {
    anthropicApiKey: string | undefined;
    openrouterApiKey: string | undefined;
  };
  secrets: {
    /**
     * Passphrase for the encrypted-file secrets backend. Undefined
     * means the operator has not configured secret storage yet —
     * secret tools will be unavailable at startup (soft-fail), not a
     * crash. When set but the backend can't decrypt the store, the
     * daemon refuses to start (loud failure, not silent degradation).
     */
    passphrase: string | undefined;
    /** Every secret value in `sycamore.toml`, by TOML path, for redacting tool results. */
    inConfig: ConfigSecret[];
  };
  mcp: {
    /** Remote MCP servers to connect to. Empty when none configured. */
    servers: { name: string; url: string; enabled: boolean }[];
    /** Re-probe cadence in seconds (default 3600). */
    healthCheckIntervalSeconds: number;
    /** Per-request timeout in seconds (default 30). */
    requestTimeoutSeconds: number;
  };
  /** Activity signals (M39). Each consumer is disabled when its key config is absent. */
  activity: {
    /** Hook command path, or undefined to disable the hook consumer. */
    hook: string | undefined;
    /** Timeout for the hook command (ms). */
    hookTimeoutMs: number;
    mqtt: {
      /** Broker URL, or undefined to disable the MQTT consumer. */
      brokerUrl: string | undefined;
      username: string | undefined;
      password: string | undefined;
      topicPrefix: string;
      qos: 0 | 1 | 2;
    };
  };
  /** Inner monologue and `note_to_self` (M50). See docs/programs/monologue.md. */
  monologue: {
    /** Master switch: `note_to_self` and monologue programs. Default off. */
    enabled: boolean;
    /** Largest note, in estimated tokens. */
    noteMaxTokens: number;
    /** Most notes one conversation may write in a rolling 24 hours. */
    notesPerConversationPerDay: number;
    /** Most unread notes waiting before new ones are refused. */
    maxPendingNotes: number;
  };
  /** The daydream timer (M50.1). See docs/programs/daydream.md. */
  daydream: {
    /** Master switch. Default off. */
    enabled: boolean;
    /** Most daydreams in one agent-local day, across every period. */
    maxPerDay: number;
    /**
     * The periods daydreams may fire in, each with its own idle time and gap
     * (M50.2). The flat `window` / `idle_minutes` / `min_gap_minutes` form is
     * one period. Never empty; never overlapping.
     */
    periods: DaydreamPeriod[];
  };
  /** Markdown vault version-pruning policy (M41). */
  vault: {
    /** Delete versions older than this many days. */
    retentionDays: number;
    /** Always keep at least this many of the most recent versions per file. */
    minKeep: number;
  };
  /** Bio-housekeeping (M42). The bio-tidy pass. */
  housekeeping: {
    /** Master switch. Default off (opt-in). */
    enabled: boolean;
    /** Model alias for the tidy call. */
    modelAlias: string;
    temperature: number;
    maxTokens: number;
    /** Eligibility: minimum `## Dream updates` sections to tidy a bio. */
    minDreamSections: number;
    /** `conversations` sweep: reap ephemeral iteration threads older than N days. */
    ephemeralConversationRetentionDays: number;
    monologueRetentionDays: number;
    /** `programs` sweep: reap terminal programs + run history older than N days. */
    terminalProgramRetentionDays: number;
    /** `shell_output` sweep: reap buffered shell_exec output files older than N hours. */
    shellOutputRetentionHours: number;
    /** `self_notes` sweep (M50): delete consumed self notes older than N days. */
    selfNotesRetentionDays: number;
  };
  /**
   * TOC context blocks (M45). For each directory that holds a `TOC.md`, inject
   * that file as a cache-friendly system block. `docsDir` is the always-on
   * built-in (Sycamore's own bundled docs); `dirs` is the operator-configured
   * list (off when empty). All paths are absolute.
   */
  /** Time awareness in conversations (M53), from `[chat]`. */
  messageTime: {
    /** Least gap, in minutes, that earns a `since_previous` on a `<sent>` tag. */
    sincePreviousMinutes: number;
  };
  contextToc: {
    dirs: string[];
    /** Built-in: the resolved bundled-docs dir, injected first. Always present. */
    docsDir: string;
    maxTokensPerToc: number;
  };
  /**
   * Agent profile (M48), from `[profile]`. Presentation data sent to every
   * chat-socket principal in `welcome`. Each field is undefined when the
   * operator hasn't set it. `avatarPath` is absolute; the file itself is
   * loaded and checked at daemon startup by `src/profile/`.
   */
  profile: {
    displayName: string | undefined;
    tagline: string | undefined;
    accentColor: string | undefined;
    avatarPath: string | undefined;
  };
  /**
   * Backup (M52), from `[backup]`. `undefined` when backups are off (no
   * `[backup] dir`). Validated at load: sources inside `$HOME`, the backups
   * dir outside every source, and rsync on `PATH`.
   */
  backup: ResolvedBackupConfig | undefined;
  /**
   * The hub (M54), from `[hub]`. `undefined` when no `url` is set, which
   * turns every `sycamore components` command off.
   */
  hub: { url: string; tokenSecret: string } | undefined;
  /** Installing components (M54), from `[components]`. */
  components: { cacheKeep: number };
  /**
   * Inbound files from sycamore-web (M55), from `[uploads]`. When `enabled`,
   * `welcome` lists the `upload` capability with `maxBytes` and `extensions`.
   */
  uploads: {
    enabled: boolean;
    maxBytes: number;
    extensions: string[];
    scan: UploadScanner;
    reminderHours: number;
    reminderMaxMessages: number;
  };
  /**
   * Outbound files in chat (M59), from `[attachments]`. When `enabled`, the
   * `chat_attach` tool is registered and `welcome` lists the `attachments`
   * capability with `maxBytes`.
   */
  attachments: {
    enabled: boolean;
    maxBytes: number;
    retentionDays: number;
    maxPerConversation: number;
    extensions: string[];
  };
  /** `[forms]`: input forms the agent opens in chat. */
  forms: {
    enabled: boolean;
    expiryMinutes: number;
  };
  startupSummary: boolean;
  /**
   * Host OS locale parsed from `process.env.LANG` (e.g. `"en_GB.UTF-8"` →
   * `"en-GB"`). `undefined` when `LANG` is missing, empty, or a POSIX
   * placeholder (`C`, `POSIX`). Used as the host-OS rung of the
   * task → conversation → global → host OS → hard-fallback chain in
   * `src/locale/resolveLocale()`.
   */
  hostLocale: string | undefined;
}

/** Resolve the default DB file path (tilde → absolute). */
const defaultDbFile = resolve(homedir(), ".sycamore/data/sycamore.sqlite");

const dbClient: DbClient = toml.database.client ?? DEFAULTS.DB_CLIENT;
const httpEnabled = toml.http.enabled ?? DEFAULTS.HTTP_ENABLED;
const httpHost = toml.http.host ?? DEFAULTS.HTTP_HOST;
const httpPort = toml.http.port ?? DEFAULTS.HTTP_PORT;
const logLevel: LogLevel = toml.log.level ?? DEFAULTS.LOG_LEVEL;
const startupSummary = toml.log.startup_summary ?? nodeEnv === "development";
const memoryStrategy = toml.memory.strategy ?? DEFAULT_MEMORY_STRATEGY;
const toolsEnabled = toml.tools.enabled ?? [];

// The backup source list follows the directories as the daemon resolves them,
// including the deprecated `[tasks].workspace_root` bridge (app.ts warns about it).
const backupDirectories = resolveDirectories(
  applyLegacyProjectsAlias(toml.directories, toml.tasks.workspace_root).overrides,
);
const backup = resolveBackupConfig(toml.backup, backupDirectories);
if (backup !== undefined) {
  assertRsyncAvailable(process.env.PATH ?? "");
}

export const config: SycamoreConfig = {
  env: nodeEnv,
  http: {
    enabled: httpEnabled,
    host: httpHost,
    port: httpPort,
  },
  db: {
    client: dbClient,
    connection: buildDbConnection(
      dbClient,
      toml.database.file,
      toml.database.connection,
      defaultDbFile,
    ),
  },
  log: {
    level: logLevel,
  },
  tools: {
    enabled: toolsEnabled,
  },
  memory: {
    strategy: memoryStrategy,
  },
  providers: {
    anthropicApiKey: getProviderApiKey(toml.providers, "anthropic"),
    openrouterApiKey: getProviderApiKey(toml.providers, "openrouter"),
  },
  secrets: {
    passphrase: toml.secrets.passphrase,
    inConfig: findConfigSecrets(toml),
  },
  mcp: {
    servers: toml.mcp.servers,
    healthCheckIntervalSeconds:
      toml.mcp.health_check_interval_seconds ?? DEFAULTS.MCP_HEALTH_CHECK_INTERVAL_SECONDS,
    requestTimeoutSeconds: toml.mcp.request_timeout_seconds ?? DEFAULTS.MCP_REQUEST_TIMEOUT_SECONDS,
  },
  activity: {
    hook: toml.activity.hook,
    hookTimeoutMs: toml.activity.hook_timeout_ms ?? ACTIVITY_DEFAULTS.HOOK_TIMEOUT_MS,
    mqtt: {
      brokerUrl: toml.activity.mqtt?.broker_url,
      username: toml.activity.mqtt?.username,
      password: toml.activity.mqtt?.password,
      topicPrefix: toml.activity.mqtt?.topic_prefix ?? ACTIVITY_DEFAULTS.MQTT_TOPIC_PREFIX,
      qos: (toml.activity.mqtt?.qos ?? ACTIVITY_DEFAULTS.MQTT_QOS) as 0 | 1 | 2,
    },
  },
  monologue: {
    enabled: toml.monologue.enabled ?? MONOLOGUE_DEFAULTS.ENABLED,
    noteMaxTokens: toml.monologue.note_max_tokens ?? MONOLOGUE_DEFAULTS.NOTE_MAX_TOKENS,
    notesPerConversationPerDay:
      toml.monologue.notes_per_conversation_per_day ??
      MONOLOGUE_DEFAULTS.NOTES_PER_CONVERSATION_PER_DAY,
    maxPendingNotes: toml.monologue.max_pending_notes ?? MONOLOGUE_DEFAULTS.MAX_PENDING_NOTES,
  },
  daydream: {
    enabled: toml.daydream.enabled ?? DAYDREAM_DEFAULTS.ENABLED,
    maxPerDay: toml.daydream.max_per_day ?? DAYDREAM_DEFAULTS.MAX_PER_DAY,
    periods: resolveDaydreamPeriods(toml.daydream),
  },
  vault: {
    retentionDays: toml.vault.retention_days ?? VAULT_DEFAULTS.RETENTION_DAYS,
    minKeep: toml.vault.min_keep ?? VAULT_DEFAULTS.MIN_KEEP,
  },
  housekeeping: {
    enabled: toml.housekeeping.enabled ?? HOUSEKEEPING_DEFAULTS.ENABLED,
    modelAlias: toml.housekeeping.model ?? HOUSEKEEPING_DEFAULTS.MODEL_ALIAS,
    temperature: toml.housekeeping.temperature ?? HOUSEKEEPING_DEFAULTS.TEMPERATURE,
    maxTokens: toml.housekeeping.max_tokens ?? HOUSEKEEPING_DEFAULTS.MAX_TOKENS,
    minDreamSections:
      toml.housekeeping.min_dream_sections ?? HOUSEKEEPING_DEFAULTS.MIN_DREAM_SECTIONS,
    ephemeralConversationRetentionDays:
      toml.housekeeping.ephemeral_conversation_retention_days ??
      HOUSEKEEPING_DEFAULTS.EPHEMERAL_CONVERSATION_RETENTION_DAYS,
    monologueRetentionDays:
      toml.housekeeping.monologue_retention_days ?? HOUSEKEEPING_DEFAULTS.MONOLOGUE_RETENTION_DAYS,
    terminalProgramRetentionDays:
      toml.housekeeping.terminal_program_retention_days ??
      HOUSEKEEPING_DEFAULTS.TERMINAL_PROGRAM_RETENTION_DAYS,
    shellOutputRetentionHours:
      toml.housekeeping.shell_output_retention_hours ??
      HOUSEKEEPING_DEFAULTS.SHELL_OUTPUT_RETENTION_HOURS,
    selfNotesRetentionDays:
      toml.housekeeping.self_notes_retention_days ??
      HOUSEKEEPING_DEFAULTS.SELF_NOTES_RETENTION_DAYS,
  },
  messageTime: {
    sincePreviousMinutes:
      toml.chat.since_previous_minutes ?? MESSAGE_TIME_DEFAULTS.SINCE_PREVIOUS_MINUTES,
  },
  contextToc: {
    dirs: (toml.context_toc.dirs ?? []).map((dir) => expandPath(dir, homedir())),
    // Built-in self-docs path, but disabled under NODE_ENV=test so the
    // request builders stay hermetic — otherwise a host that happens to have
    // a real `~/.local/share/sycamore/docs/TOC.md` (e.g. after `npm run dev`)
    // would inject an extra system block into block-count assertions.
    docsDir: nodeEnv === "test" ? "" : resolveDirectories(toml.directories).docs,
    maxTokensPerToc: toml.context_toc.max_tokens_per_toc ?? CONTEXT_TOC_DEFAULTS.MAX_TOKENS_PER_TOC,
  },
  profile: {
    displayName: toml.profile.display_name,
    tagline: toml.profile.tagline,
    accentColor: toml.profile.accent_color,
    avatarPath: resolveAvatarPath(toml.profile.avatar, preliminaryDirs.sycamore),
  },
  backup,
  hub:
    toml.hub.url === undefined
      ? undefined
      : {
          url: toml.hub.url.replace(/\/+$/, ""),
          tokenSecret: toml.hub.token_secret ?? COMPONENTS_DEFAULTS.TOKEN_SECRET,
        },
  components: { cacheKeep: toml.components.cache_keep ?? COMPONENTS_DEFAULTS.CACHE_KEEP },
  uploads: {
    enabled: toml.uploads.enabled ?? UPLOADS_DEFAULTS.ENABLED,
    maxBytes: toml.uploads.max_bytes ?? UPLOADS_DEFAULTS.MAX_BYTES,
    extensions: toml.uploads.extensions ?? [...UPLOADS_DEFAULTS.EXTENSIONS],
    scan: toml.uploads.scan ?? UPLOADS_DEFAULTS.SCAN,
    reminderHours: toml.uploads.reminder_hours ?? UPLOADS_DEFAULTS.REMINDER_HOURS,
    reminderMaxMessages:
      toml.uploads.reminder_max_messages ?? UPLOADS_DEFAULTS.REMINDER_MAX_MESSAGES,
  },
  attachments: {
    enabled: toml.attachments.enabled ?? ATTACHMENTS_DEFAULTS.ENABLED,
    maxBytes: toml.attachments.max_bytes ?? ATTACHMENTS_DEFAULTS.MAX_BYTES,
    retentionDays: toml.attachments.retention_days ?? ATTACHMENTS_DEFAULTS.RETENTION_DAYS,
    maxPerConversation:
      toml.attachments.max_per_conversation ?? ATTACHMENTS_DEFAULTS.MAX_PER_CONVERSATION,
    extensions: toml.attachments.extensions ?? [...ATTACHMENTS_DEFAULTS.EXTENSIONS],
  },
  forms: {
    enabled: toml.forms.enabled ?? FORMS_DEFAULTS.ENABLED,
    expiryMinutes: toml.forms.expiry_minutes ?? FORMS_DEFAULTS.EXPIRY_MINUTES,
  },
  startupSummary,
  hostLocale: parseLangString(process.env.LANG),
};
