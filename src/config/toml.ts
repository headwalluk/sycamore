/**
 * TOML config loader.
 *
 * Reads `~/.sycamore/sycamore.toml` (or the path resolved by the
 * directories module) and returns typed config sections. Missing file
 * is not an error — all sections have sensible defaults.
 *
 * `sycamore.toml` is the single home for operator-facing config: HTTP
 * binding, database, logging, tool enablement, per-tool settings,
 * directory overrides, providers + API keys, the secrets-backend
 * passphrase, and the chat socket override. `process.env` is reserved
 * for OS / Node conventions only (`NODE_ENV`, `LANG`, `HOME`, `XDG_*`, …).
 *
 * Deliberately does not import `src/lib/log.js`. The logger reads
 * `config.log.level` at module-init, and config imports this loader
 * — bringing the logger into the loader would close a circular
 * import that breaks at module-evaluation time. Operator-facing
 * diagnostics for "loaded TOML" live in the startup banner instead.
 */

import { readFileSync, statSync } from "node:fs";
import { parse as parseToml } from "smol-toml";
import {
  assertPeriodsDoNotOverlap,
  parseDaydreamWindow,
  type DaydreamPeriod,
} from "../daydream/window.js";
import { validateBcp47 } from "../locale/index.js";
import {
  LOG_LEVELS,
  DB_CLIENTS,
  FILE_PERMISSIONS,
  PROFILE_LIMITS,
  DAYDREAM_DEFAULTS,
  BACKUP_DEFAULTS,
  COMPONENTS_DEFAULTS,
  UPLOAD_LIMITS,
  UPLOAD_SCANNERS,
  ATTACHMENT_LIMITS,
  FORMS_DEFAULTS,
  type LogLevel,
  type DbClient,
  type UploadScanner,
} from "../constants.js";
import { ATTACHMENT_MIME_TYPES, isKnownAttachmentExtension } from "../attachments/types.js";
import type { AliasEntry, AliasMap } from "../providers/aliases.js";
import { isModelModalities, type ModelModalities } from "../providers/model-modalities.js";

// ── Parsed shape ──────────────────────────────────────────────────

export interface TomlDirectoriesConfig {
  sycamore?: string;
  handlers?: string;
  memory?: string;
  data?: string;
  /**
   * Operator-written helpers (shell scripts, binaries) invoked via
   * `shell_exec`. Renamed from `tools` in v0.29.2 to disambiguate
   * from the first-party Sycamore `Tool` interface.
   */
  helpers?: string;
  addressBook?: string;
  /**
   * Root directory under which program / project workspaces are created
   * (default `~/Projects/`). The agent runs as its own POSIX user, so this
   * is simply the agent's projects directory — the centre of gravity for
   * its work, with programs and helpers acting on what lives here.
   *
   * Superseded `[tasks].workspace_root`, which is still accepted as a
   * deprecated alias (with a startup warning) for one migration window.
   */
  projects?: string;
  documents?: string;
  downloads?: string;
  pictures?: string;
  music?: string;
  videos?: string;
}

export interface TomlToolsConfig {
  enabled?: string[];
  defaults?: {
    timeout_seconds?: number;
  };
  /**
   * Raw `[tools.web_fetch]` section. Parsed by
   * `src/tools/web-fetch/config.ts` at tool-registration time; left
   * loosely-typed here so the TOML loader doesn't need to know the
   * per-tool schema of every tool in the project.
   */
  web_fetch?: unknown;
  /**
   * Raw `[tools.web_search]` section. Parsed by
   * `src/tools/web-search/config.ts` at tool-registration time.
   */
  web_search?: unknown;
  [toolName: string]: unknown;
}

export interface TomlProvidersConfig {
  [providerName: string]: unknown;
}

/**
 * A `[providers.<name>]` section that declares a LocalProvider
 * instance. Parsed from TomlProvidersConfig via
 * `parseLocalProviderConfigs`.
 */
export interface LocalProviderTomlConfig {
  name: string;
  baseUrl: string;
  protocol?: "ollama-native" | "openai";
  apiKey?: string;
}

/**
 * Per-model operator override parsed from a
 * `[providers.<name>.models."<model_id>"]` section. The catalogue
 * applies these on top of provider-reported data.
 */
export interface ModelOverride {
  contextTokens?: number;
  modalities?: ModelModalities;
}

export interface TomlSchedulerConfig {
  fallback_tick_seconds?: number;
  max_concurrent_runs?: number;
  candidate_budget_per_tick?: number;
  shutdown_grace_seconds?: number;
  trigger_retry_limit?: number;
  trigger_retry_backoff_seconds?: number;
}

export interface TomlMemoryConsolidationConfig {
  model_alias?: string;
  temperature?: number;
  /**
   * Absolute token threshold for consolidation. Used as the fallback
   * when `threshold_pct` is unset or when the active alias's context
   * window is unknown. Legacy configs that only set this keep working
   * unchanged.
   */
  threshold_tokens?: number;
  /**
   * Context-relative threshold. Expressed as a percentage of the
   * active conversation's chat-alias context window. When set and the
   * catalogue knows the context window, `threshold_pct * ctx / 100`
   * overrides `threshold_tokens`. Operators routing aliases at
   * small-context local models want this — a 40% threshold against a
   * 32k qwen2 model is 12800 tokens, vs. 8000 tokens for an Anthropic
   * 200k model. Validated to 1–100.
   */
  threshold_pct?: number;
  target_pct?: number;
  min_keep_turns?: number;
  idle_timeout_minutes?: number;
}

export interface TomlMemoryCompressionConfig {
  enabled?: boolean;
  model_alias?: string;
  /**
   * The N most-recent completed turns (by sequence DESC) are exempt from
   * the post-turn compression sweep, so their raw detail remains available
   * for immediate follow-up turns. Default `3`. Set to `0` to compress
   * every eligible turn immediately.
   */
  hot_buffer_size?: number;
}

export interface TomlMemoryShortTermConfig {
  max_age_hours?: number;
  max_size_kb?: number;
}

export interface TomlMemoryLongTermConfig {
  max_size_kb?: number;
  /**
   * Long-term rollup (M42.3): keep roughly this many raw daily files; a run fires
   * only when the count exceeds it. Default `14`. Tier-shape, not pass-mechanics.
   */
  max_daily_files?: number;
  /** How many of the oldest dailies a rollup run decants. Default `4`. */
  decant_batch_size?: number;
  /** A `misc.md` subsection past this many bullets graduates to its own file. Default `10`. */
  misc_promote_bullets?: number;
  /** Memory catalog (M49): token budget for pinned topics loaded in full. Default `16384`. */
  pin_budget_tokens?: number;
  /** Memory catalog (M49): dailies from the last N days are loaded in full. Default `3`. */
  recent_dailies_days?: number;
  /** Memory catalog (M49): a topic past this many tokens is split by the decant. Default `3072`. */
  topic_max_tokens?: number;
}

export interface TomlMemoryCoreConfig {
  /**
   * Core memory's size budget in estimated tokens (M49 phase 3). The `core`
   * housekeeping target moves sections down to long-term memory while `core.md`
   * is over it. Default `6000`.
   */
  max_tokens?: number;
}

export interface TomlMemoryDreamConfig {
  schedule?: string;
  emergency_threshold_kb?: number;
}

export interface TomlMemoryConfig {
  strategy?: string;
  consolidation?: TomlMemoryConsolidationConfig;
  compression?: TomlMemoryCompressionConfig;
  short_term?: TomlMemoryShortTermConfig;
  core?: TomlMemoryCoreConfig;
  long_term?: TomlMemoryLongTermConfig;
  dream?: TomlMemoryDreamConfig;
}

export interface TomlChatConfig {
  /**
   * After this many turns, the post-turn sweep runs a cheap LLM call to
   * auto-generate a conversation title from the opening exchange. A
   * value of 0 disables auto-titling. Locale-independent: triggered
   * from a NULL `conversations.title_autogenerated_at` column, not from
   * a title-string match.
   */
  auto_title_after_turns?: number;
  /**
   * Model alias used by the auto-titler. Defaults to `"fast"` — the
   * same cheap alias used for compression and consolidation.
   */
  auto_title_model?: string;
  /**
   * Maximum tool-use rounds a single interactive chat turn may take before
   * the tool loop is force-terminated. Compute-heavy conversational work
   * (building a helper, iterating on a script) can legitimately need more
   * than the built-in default. Applies to the interactive chat surface
   * (socket / TUI); background tasks and programs carry their own caps.
   * Must be a positive whole number. Defaults to `DEFAULT_MAX_TOOL_ROUNDS`
   * (20) when unset.
   */
  max_tool_rounds?: number;
  /**
   * Whether a client's conversation switcher (the socket `/switch` list)
   * includes program iteration threads — the ephemeral `(program)`
   * conversations each program run creates, tagged `metadata.source =
   * "program"`. These are machine-driven and clutter a human switcher, so
   * they are hidden by default. Set `true` to surface them (useful when
   * inspecting program behaviour during development). Defaults to `false`.
   */
  show_program_conversations?: boolean;
  /**
   * Whether a client's conversation switcher lists the agent's inner
   * monologue conversations (M50), read-only. A development tool, like
   * `show_program_conversations`. Nobody can send into a monologue whatever
   * this is set to. Defaults to `false`.
   */
  show_monologue_conversations?: boolean;
  /**
   * Time awareness (M53): each message the agent receives carries a
   * `<sent at="…"/>` tag, plus `since_previous="…"` when the gap since the
   * previous turn is at least this many minutes. Must be a positive whole
   * number. Defaults to `MESSAGE_TIME_DEFAULTS.SINCE_PREVIOUS_MINUTES` (60).
   */
  since_previous_minutes?: number;
  /**
   * Override the chat socket path. When unset, the daemon uses
   * `/var/sycamore/<agent_user>.sock` in production and
   * `<projectRoot>/var/<agent_user>.sock` in development. Set this
   * when an operator needs the socket somewhere unusual; otherwise the
   * defaults are correct and discoverable via `ls /var/sycamore/`.
   */
  socket_path?: string;
  /**
   * POSIX group to `chown` the chat socket to at bind time. When unset,
   * the socket keeps whatever group it is created with — under the
   * production `/var/sycamore/` directory that is the `sycamore` group
   * (inherited via the directory's setgid bit), which is correct and
   * needs no override. Set this when `socket_path` points somewhere
   * without that inheritance (e.g. `/tmp/sycamore.sock`), where the
   * socket would otherwise land in the agent user's *primary* group and
   * no other account could connect. The daemon must own the socket and
   * be a member of the target group; if it can't apply the group it logs
   * a loud warning and leaves the socket in its default group rather than
   * failing to start — the chat socket is an optional surface.
   */
  socket_group?: string;
  /**
   * POSIX logins of the people who may run operator-only chat commands
   * (today, `/dream` and the `dream` protocol message) over the socket.
   * Everyone else who can chat is refused them. Unset or empty: nobody
   * can, and the operator runs `sycamore memory dream` from the shell.
   */
  operators?: string[];
}

export interface TomlTasksConfig {
  /**
   * Root directory under which task workspaces are created when a task
   * doesn't pass an explicit `workspace_path`. Tilde-expanded.
   * Default: `~/Projects/`.
   */
  workspace_root?: string;
  /**
   * Default iteration cadence in seconds. Injected into the task-context
   * system prompt so the agent knows what interval to pass to
   * `task_schedule_next`, and used as the fallback retry delay when the
   * agent forgets to call a control tool. When absent, stuck iterations
   * fall back to a hard-coded 15 minutes.
   */
  default_iteration_cadence_seconds?: number;
}

export interface TomlAgentConfig {
  /**
   * Operator's preferred locale as a BCP-47 tag (e.g. `"en-GB"`,
   * `"fr-FR"`). Validated at TOML load time via `Intl.Locale`; invalid
   * tags fail loudly at startup. When absent, the locale resolver falls
   * through to the host OS `LANG` env var, then to the hard fallback.
   */
  locale?: string;
}

/**
 * `[profile]` — how the agent presents itself to chat-socket clients
 * (M48). Everything here is sent to every principal in the `welcome`
 * message, so it must stay presentation-only. Operator-set only: no
 * tool writes it (security rule 3).
 */
export interface TomlProfileConfig {
  /** Human-facing name, e.g. `"Zee"`. Trimmed, single line, at most 64 characters. */
  display_name?: string;
  /** One-line description. Trimmed, single line, at most 120 characters. */
  tagline?: string;
  /** Accent colour as `#RRGGBB`. Nothing else is accepted. */
  accent_color?: string;
  /**
   * Avatar image path: absolute, `~/…`, or relative to the Sycamore
   * directory (`~/.sycamore/`). PNG, JPEG or WebP only; checked at
   * startup by `src/profile/avatar.ts`.
   */
  avatar?: string;
}

export interface TomlCaptureConfig {
  /**
   * When true, every task iteration's canonical request + response (or
   * error) is written to the captures dir, parallel to how the chat
   * socket's `/capture on` slash command works for chat turns. Default
   * `false`. Useful for debugging task-iteration prompt shape and for
   * one-off cost / token-budget investigations.
   */
  iterations?: boolean;
  /**
   * When true, every scheduler-dispatched Flow A trigger (event
   * triggers and the like) has its canonical request + response (or
   * error) written to the captures dir. Default `false`. Useful for confirming what the
   * model actually received — in particular which tools were on the
   * request when behaviour looks wrong in a scheduler-dispatched turn.
   */
  triggers?: boolean;
}

/**
 * `[gateways.chat]` — settings for the operator's direct chat surface
 * (the chat socket: the TUI and the web UI). Currently only carries the
 * image-attach allowlist; rate limits and other gateway concerns aren't
 * needed for a single-operator local chat path.
 */
export interface TomlGatewaysChatConfig {
  /**
   * Path-prefix allowlist for chat-driven image auto-attach (M33.8).
   * When the operator pastes an absolute path ending in a recognised
   * image extension into chat, Sycamore loads + scales + attaches it
   * as an `ImageBlock` only if the path matches one of these prefixes.
   *
   * Each entry should end with `/` to avoid prefix collisions
   * (`~/Picturesx/foo` matching `~/Pictures`). `~` is expanded at
   * use time. The escape hatches:
   *
   *   - `["/"]` — accept any path the Sycamore user can read.
   *   - `[]` — disable auto-attach entirely.
   *
   * Default: `[]` (auto-attach off). A typical setting is
   * `["~/Pictures/", "~/Documents/", "~/Projects/"]`.
   */
  inbound_media_paths?: string[];
}

export interface TomlGatewaysConfig {
  chat?: TomlGatewaysChatConfig;
}

export interface TomlSecretsConfig {
  /**
   * Backend identifier. Only `"encrypted-file"` is supported in v1;
   * other values are accepted at parse time (forward-compatibility
   * with future `pass` / `keepassxc` / `vault` adapters) but will
   * produce a startup error if the corresponding adapter isn't
   * registered.
   */
  backend?: string;
  /**
   * Override the default file path for the encrypted-file backend.
   * Tilde-expanded. Default: `<data>/secrets.enc`.
   */
  file?: string;
  /**
   * Master passphrase for the encrypted-file backend. The 0600 mode
   * gate on `sycamore.toml` is what protects this value at rest.
   */
  passphrase?: string;
}

/**
 * `[vault]` — version-pruning policy for the markdown vault (M41). The
 * vault itself (`src/vault/`) needs no config to operate; this section only
 * tunes how aggressively old versions are pruned during housekeeping.
 */
export interface TomlVaultConfig {
  /** Delete versions older than this many days. Default `90`. */
  retention_days?: number;
  /** Always keep at least this many of the most recent versions. Default `10`. */
  min_keep?: number;
}

/**
 * `[housekeeping]` — the bio-tidy pass (M42). Default-off; the schedule lives
 * in the `sycamore-housekeeping.timer` systemd unit, not here (mirroring how
 * the dream's real schedule is its timer, not `[memory.dream]`).
 */
export interface TomlHousekeepingConfig {
  /** Master switch. Default `false` — opt-in while Phase 1 is validated. */
  enabled?: boolean;
  /** Model alias for the tidy call. Default `"fast"`; `"code"` recommended. */
  model?: string;
  /** Sampling temperature. Default `0.2`. */
  temperature?: number;
  /** Output budget for the rewritten bio. Default `8192`. */
  max_tokens?: number;
  /** Eligibility: minimum `## Dream updates` sections to tidy a bio. Default `3`. */
  min_dream_sections?: number;
  /**
   * Which housekeeping domains run, e.g. `["bios", "core", "long_term"]`. Default
   * `["bios"]`. The LLM tidies `core` and `long_term` (M42.3 topic-decant rollup)
   * are opt-in, as are the deterministic DB-prune sweeps `conversations` (reap
   * ephemeral program/cron iteration threads) and `programs` (reap terminal
   * programs + their run history).
   */
  targets?: string[];
  /**
   * `conversations` sweep: reap ephemeral iteration conversations whose
   * `updated_at` is older than this many days. Default `14`.
   */
  ephemeral_conversation_retention_days?: number;
  /**
   * `conversations` sweep (M50): reap inner monologues the dream has finalised
   * once their `updated_at` is older than this many days. An open monologue is
   * never reaped. Default `30`.
   */
  monologue_retention_days?: number;
  /**
   * `programs` sweep: reap terminal (completed/cancelled/failed) programs whose
   * `updated_at` is older than this many days, along with their run history.
   * Never touches a program's workspace. Default `30`.
   */
  terminal_program_retention_days?: number;
  /**
   * `self_notes` sweep (M50): delete consumed self notes older than this many
   * days. Default `14`.
   */
  self_notes_retention_days?: number;
  /**
   * `shell_output` sweep: reap buffered `shell_exec` output files older than this
   * many **hours** (the buffer dir is pure scratch). Default `24`.
   */
  shell_output_retention_hours?: number;
  /** `captures` sweep: delete capture files older than this many hours. Default `168` (a week). */
  capture_retention_hours?: number;
  /**
   * `tempfiles` sweep: delete editor backups (`file~`, `#file#`) in the
   * agent's own directories once they're older than this many hours. Default `24`.
   */
  tempfiles_retention_hours?: number;
  /**
   * Retired in M49 phase 3 (core now runs whenever there's unfiled material or
   * it's over `[memory.core].max_tokens`). Still parsed so an existing TOML
   * keeps loading; the housekeeping CLI warns that it's ignored.
   */
  core_min_growth_tokens?: number;
  /**
   * Long-term rollup (M42.3) output budget for one decant batch. Default `16384`
   * — a batch rewrites several topic files in one response.
   */
  rollup_max_tokens?: number;
}

/**
 * `[backup]` — the mirror + snapshot backup (M52). `dir` is the switch: with
 * no `dir`, backups are off entirely.
 */
export interface TomlBackupConfig {
  /** Where the mirror, snapshots and restores live. Tilde-expanded. No default. */
  dir?: string;
  /** Directories to back up beyond the ones `[directories]` knows about. Tilde-expanded. */
  extra_dirs?: string[];
  /** rsync exclude patterns. Replaces the built-in list rather than extending it. */
  excludes?: string[];
  /** Snapshots older than this many days are pruned. Default `60`. */
  snapshot_max_days?: number;
}

/**
 * `[hub]` — the sycamore-hub this instance talks to (M54). `url` is the switch:
 * with no `url`, every `sycamore components` command refuses and the
 * `components` housekeeping target is skipped.
 */
export interface TomlHubConfig {
  /** The hub's base address, without `/v1`: `http://sycamorehub.local:4020`. No default. */
  url?: string;
  /** The name of the secret holding this agent's hub token. Default `socials_token`. */
  token_secret?: string;
}

/** `[components]` — installing components from the hub (M54). */
export interface TomlComponentsConfig {
  /** Releases kept in the local cache per component, for rollback. Default `3`. */
  cache_keep?: number;
}

/**
 * `[uploads]` — inbound files from sycamore-web (M55). `enabled` is the
 * switch, and also decides whether `welcome` lists the `upload` capability.
 */
export interface TomlUploadsConfig {
  /** Default `false`. */
  enabled?: boolean;
  /** Largest file accepted, in bytes. Default 10 MiB. */
  max_bytes?: number;
  /** Allowed extensions, lower case, no dot. Default: spreadsheets, documents, text, images. */
  extensions?: string[];
  /** `"clamdscan"` (default), `"clamscan"`, or `"off"`, which must be explicit. */
  scan?: UploadScanner;
  /** Hours a waiting file keeps getting a note. Default `24`. */
  reminder_hours?: number;
  /** Most notes per waiting file. Default `5`. */
  reminder_max_messages?: number;
}

/**
 * `[attachments]` — outbound files in chat (M59). `enabled` is the switch: it
 * registers the `chat_attach` tool and lists the `attachments` capability in
 * `welcome`.
 */
/**
 * `[forms]` — input forms. `enabled` registers `form_open` and lists the
 * `forms` capability in `welcome`.
 */
export interface TomlFormsConfig {
  /** Default `true`. */
  enabled?: boolean;
  /** How long a form waits for an answer, in minutes. Default `60`, at most a week. */
  expiry_minutes?: number;
}

export interface TomlAttachmentsConfig {
  /** Default `false`. */
  enabled?: boolean;
  /** Largest file the agent can attach, in bytes. Default 10 MiB. */
  max_bytes?: number;
  /** Days a copy is kept before it's deleted. Default `7`. */
  retention_days?: number;
  /** Most live attachments in one conversation. Default `50`. */
  max_per_conversation?: number;
  /** Allowed extensions, lower case, no dot, each one in `ATTACHMENT_MIME_TYPES`. */
  extensions?: string[];
}

/**
 * `[context_toc]` — TOC context-block injection (M45). For each listed
 * directory that contains a `TOC.md`, inject that file as a system block so the
 * agent knows the corpus exists and can `file_read` into it. Off unless `dirs`
 * is non-empty — the list IS the opt-in.
 */
export interface TomlContextTocConfig {
  /**
   * Directories to scan for a `TOC.md`. Tilde-expanded by the config module.
   * Only listed directories are ever read, so a stray `TOC.md` elsewhere is
   * inert. Default `[]` (feature off).
   */
  dirs?: string[];
  /** Per-directory estimated-token budget; bodies over it are truncated + logged. Default `2000`. */
  max_tokens_per_toc?: number;
}

export interface TomlHttpConfig {
  /**
   * Whether the daemon binds the HTTP listener at all. Default `false`:
   * nothing in Sycamore talks to it (chat, the CLI and the scheduler go
   * through the socket and the database), and leaving it off means
   * several agents can share a host without each needing its own port.
   * Turn it on for `POST /events`.
   */
  enabled?: boolean;
  /** Default `127.0.0.1`. */
  host?: string;
  /** Default `3000`. Validated to the TCP port range. */
  port?: number;
}

export interface TomlDatabaseConfig {
  /** Default `better-sqlite3`. Validated against the supported clients. */
  client?: DbClient;
  /**
   * SQLite file path. Tilde-expanded. Ignored by `pg` / `mysql2`.
   * Default `~/.sycamore/data/sycamore.sqlite`.
   */
  file?: string;
  /**
   * Connection string for `pg` / `mysql2`. Required when client isn't
   * SQLite. Ignored by `better-sqlite3`.
   */
  connection?: string;
}

export interface TomlLogConfig {
  /** Default `info`. Validated against `LOG_LEVELS`. */
  level?: LogLevel;
  /**
   * Whether to render the diagnostic banner at startup. Default
   * `true` in development, `false` in production.
   */
  startup_summary?: boolean;
}

export interface TomlMcpServerConfig {
  /** Stable identifier; becomes the `<name>_` prefix on each discovered tool. */
  name: string;
  /** Remote streamable-http endpoint, e.g. `https://api.example.com/mcp`. */
  url: string;
  /** Whether to connect to this server. Default `true`. */
  enabled: boolean;
}

export interface TomlMcpConfig {
  /** Remote MCP servers to connect to. Each `[[mcp.servers]]` table. */
  servers: TomlMcpServerConfig[];
  /**
   * How often to re-probe each server's availability, in seconds. A
   * long-running daemon never restarts to re-verify MCP connectivity — this
   * timer picks up servers that come up (or go down) after startup. Default
   * `3600` (hourly); minimum `60`.
   */
  health_check_interval_seconds?: number;
  /** Per-request timeout in seconds for discovery and tool calls. Default `30`; minimum `1`. */
  request_timeout_seconds?: number;
}

/**
 * `[monologue]` — the inner monologue and `note_to_self` (M50). On by default.
 */
export interface TomlMonologueConfig {
  /** Master switch: turns on `note_to_self` and monologue programs. Default `true`. */
  enabled?: boolean;
  /** Largest note, in estimated tokens. Default `80`. */
  note_max_tokens?: number;
  /** Most notes one conversation may write in a rolling 24 hours. Default `5`. */
  notes_per_conversation_per_day?: number;
  /** Most unread notes waiting for the monologue. Default `50`. */
  max_pending_notes?: number;
}

/**
 * One `[[daydream.periods]]` entry (M50.2): a window with its own idle time
 * and gap. All three keys are required.
 */
export interface TomlDaydreamPeriodConfig {
  /** Agent-local window, `"HH:MM-HH:MM"`, may cross midnight. */
  window: string;
  /** Minutes with no human conversation before a daydream can fire. */
  idle_minutes: number;
  /** Minimum minutes since the last daydream attempt. */
  min_gap_minutes: number;
}

/**
 * `[daydream]` — the daydream timer (M50.1). On by default. Fires one
 * non-urgent program (schedule_kind "daydream") when the agent has been idle.
 * Either the flat `window` / `idle_minutes` / `min_gap_minutes` (one period)
 * or `[[daydream.periods]]` (several, M50.2), never both.
 */
export interface TomlDaydreamConfig {
  /** Master switch for the daydream timer. Default `true`. */
  enabled?: boolean;
  /** Minutes with no human conversation before a daydream can fire. Default `20`. */
  idle_minutes?: number;
  /** Minimum minutes between daydream attempts. Default `60`. */
  min_gap_minutes?: number;
  /** Most daydreams in one agent-local day. Default `8`. */
  max_per_day?: number;
  /** Agent-local window, `"HH:MM-HH:MM"`, may cross midnight. Default `"09:00-21:00"`. */
  window?: string;
  /** Several periods in place of the flat keys (M50.2). Non-empty, non-overlapping. */
  periods?: TomlDaydreamPeriodConfig[];
}

export interface TomlActivityMqttConfig {
  /** Broker URL, e.g. `mqtt://127.0.0.1:1883`. Omit to disable the MQTT consumer. */
  broker_url?: string;
  username?: string;
  password?: string;
  /** Topic prefix, e.g. `sycamore/zee`. Default `sycamore`. */
  topic_prefix?: string;
  /** Publish QoS (0, 1, or 2). Default `0`. */
  qos?: number;
}

export interface TomlActivityConfig {
  /** Path to an executable run fire-and-forget on every signal. Omit to disable the hook. */
  hook?: string;
  /** Kill the hook command if it runs longer than this (ms). Default `5000`. */
  hook_timeout_ms?: number;
  mqtt?: TomlActivityMqttConfig;
}

export interface SycamoreTomlConfig {
  agent: TomlAgentConfig;
  profile: TomlProfileConfig;
  directories: TomlDirectoriesConfig;
  tools: TomlToolsConfig;
  providers: TomlProvidersConfig;
  aliases: AliasMap;
  scheduler: TomlSchedulerConfig;
  memory: TomlMemoryConfig;
  tasks: TomlTasksConfig;
  chat: TomlChatConfig;
  capture: TomlCaptureConfig;
  gateways: TomlGatewaysConfig;
  secrets: TomlSecretsConfig;
  mcp: TomlMcpConfig;
  monologue: TomlMonologueConfig;
  daydream: TomlDaydreamConfig;
  activity: TomlActivityConfig;
  vault: TomlVaultConfig;
  housekeeping: TomlHousekeepingConfig;
  backup: TomlBackupConfig;
  hub: TomlHubConfig;
  components: TomlComponentsConfig;
  uploads: TomlUploadsConfig;
  attachments: TomlAttachmentsConfig;
  forms: TomlFormsConfig;
  context_toc: TomlContextTocConfig;
  http: TomlHttpConfig;
  database: TomlDatabaseConfig;
  log: TomlLogConfig;
}

// ── Loader ────────────────────────────────────────────────────────

/**
 * Hermetic empty config. Exported so the config module can hand out a
 * known-empty TOML object during `NODE_ENV=test` runs without touching
 * the operator's live `sycamore.toml`. Production / development paths
 * use `loadTomlConfig(path)` instead, which reads from disk.
 */
export const EMPTY_TOML_CONFIG: SycamoreTomlConfig = {
  agent: {},
  profile: {},
  directories: {},
  tools: {},
  providers: {},
  aliases: {},
  scheduler: {},
  memory: {},
  tasks: {},
  chat: {},
  capture: {},
  gateways: {},
  secrets: {},
  mcp: { servers: [] },
  monologue: {},
  daydream: {},
  activity: {},
  vault: {},
  housekeeping: {},
  backup: {},
  hub: {},
  components: {},
  uploads: {},
  attachments: {},
  forms: {},
  context_toc: {},
  http: {},
  database: {},
  log: {},
};

/**
 * Parse raw TOML text into a typed config. Exported for testing
 * without filesystem access.
 */
/**
 * Parse a raw TOML [aliases] section into an AliasMap.
 * Entries can be:
 *   - Strings: `chat = "anthropic/claude-sonnet-4-6"`
 *   - Tables: `[aliases.chat]` with `model`, `temperature`, `top_p`, etc.
 */
function parseAliases(raw: Record<string, unknown> | undefined): AliasMap {
  if (!raw) return {};

  const result: AliasMap = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      result[name] = value;
    } else if (typeof value === "object" && value !== null) {
      const obj = value as Record<string, unknown>;
      if (typeof obj.model !== "string") {
        throw new Error(
          `Alias "${name}" is a table but missing required "model" field. ` +
            `Expected: [aliases.${name}] with model = "provider/model".`,
        );
      }
      const entry: AliasEntry & { model: string } = { model: obj.model };
      if (typeof obj.temperature === "number") entry.temperature = obj.temperature;
      if (typeof obj.top_p === "number") entry.topP = obj.top_p;
      if (typeof obj.max_tokens === "number") entry.maxTokens = obj.max_tokens;
      if (Array.isArray(obj.stop_sequences)) {
        entry.stopSequences = obj.stop_sequences.filter(
          (sequence): sequence is string => typeof sequence === "string",
        );
      }
      result[name] = entry;
    } else {
      throw new Error(
        `Alias "${name}" has invalid type: ${typeof value}. ` +
          `Expected a string or a table with "model" field.`,
      );
    }
  }
  return result;
}

/**
 * Extract LocalProvider declarations from a raw [providers.*] section.
 *
 * Each section becomes one LocalProviderTomlConfig. Sections whose
 * name matches a built-in provider (Anthropic, OpenRouter) are
 * skipped silently — the built-ins are configured via env vars, and
 * a same-named `[providers.anthropic]` section would collide at
 * registration time. Future `[providers.anthropic.models.<id>]`
 * per-model overrides (M28.3) will consume those same sections
 * without triggering this helper, because they're nested tables
 * rather than leaf keys.
 */
export function parseLocalProviderConfigs(
  raw: TomlProvidersConfig,
  reservedNames: readonly string[] = ["anthropic", "openrouter"],
): LocalProviderTomlConfig[] {
  const result: LocalProviderTomlConfig[] = [];
  for (const [name, value] of Object.entries(raw)) {
    if (reservedNames.includes(name)) continue;
    if (!value || typeof value !== "object") {
      throw new Error(`[providers.${name}] must be a table`);
    }
    const section = value as Record<string, unknown>;

    // A section with only nested tables (e.g. [providers.<name>.models.<id>])
    // has no leaf keys; those are M28.3 operator overrides, not
    // provider declarations. Skip sections with no base_url.
    if (section.base_url === undefined) continue;

    if (typeof section.base_url !== "string") {
      throw new Error(
        `[providers.${name}].base_url must be a string, got ${typeof section.base_url}`,
      );
    }
    const baseUrl = section.base_url;

    let protocol: "ollama-native" | "openai" | undefined;
    if (section.protocol !== undefined) {
      if (section.protocol !== "ollama-native" && section.protocol !== "openai") {
        throw new Error(
          `[providers.${name}].protocol must be "ollama-native" or "openai", ` +
            `got ${JSON.stringify(section.protocol)}`,
        );
      }
      protocol = section.protocol;
    }

    let apiKey: string | undefined;
    if (section.api_key !== undefined) {
      if (typeof section.api_key !== "string") {
        throw new Error(`[providers.${name}].api_key must be a string`);
      }
      apiKey = section.api_key;
    }

    const entry: LocalProviderTomlConfig = { name, baseUrl };
    if (protocol !== undefined) entry.protocol = protocol;
    if (apiKey !== undefined) entry.apiKey = apiKey;
    result.push(entry);
  }
  return result;
}

/**
 * Extract per-model operator overrides from `[providers.<name>.models.<id>]`
 * sections across ALL providers (local and built-in alike). Returns a
 * flat map keyed by the full `<provider>/<model>` id so the catalogue
 * can apply them directly without re-walking the tree.
 *
 * Unlike `parseLocalProviderConfigs`, this helper does NOT skip
 * reserved provider names — operators are encouraged to override
 * Anthropic / OpenRouter per-model settings via
 * `[providers.anthropic.models."<id>"]` just as they would for a local
 * box.
 */
export function parseModelOverrides(raw: TomlProvidersConfig): Record<string, ModelOverride> {
  const result: Record<string, ModelOverride> = {};

  for (const [providerName, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object") continue;
    const section = value as Record<string, unknown>;
    const models = section.models;
    if (!models || typeof models !== "object") continue;

    for (const [modelId, modelValue] of Object.entries(models as Record<string, unknown>)) {
      if (!modelValue || typeof modelValue !== "object") {
        throw new Error(`[providers.${providerName}.models."${modelId}"] must be a table`);
      }
      const modelSection = modelValue as Record<string, unknown>;
      const override: ModelOverride = {};

      if (modelSection.context_tokens !== undefined) {
        const ctx = modelSection.context_tokens;
        if (typeof ctx !== "number" || !Number.isInteger(ctx) || ctx <= 0) {
          throw new Error(
            `[providers.${providerName}.models."${modelId}"].context_tokens ` +
              `must be a positive integer, got ${JSON.stringify(ctx)}`,
          );
        }
        override.contextTokens = ctx;
      }

      if (modelSection.modalities !== undefined) {
        const mods = modelSection.modalities;
        if (!isModelModalities(mods)) {
          throw new Error(
            `[providers.${providerName}.models."${modelId}"].modalities ` +
              `must be one of "text", "text+image", "text+image+audio", "text+audio"; ` +
              `got ${JSON.stringify(mods)}`,
          );
        }
        override.modalities = mods;
      }

      result[`${providerName}/${modelId}`] = override;
    }
  }

  return result;
}

export function parseTomlConfig(raw: string): SycamoreTomlConfig {
  const parsed = parseToml(raw) as Record<string, unknown>;

  const rawAgent = (parsed.agent ?? {}) as Record<string, unknown>;
  const agent: TomlAgentConfig = {};
  if (rawAgent.locale !== undefined) {
    if (typeof rawAgent.locale !== "string") {
      throw new Error(
        `Invalid [agent].locale: expected a BCP-47 string, got ${typeof rawAgent.locale}.`,
      );
    }
    agent.locale = validateBcp47(rawAgent.locale, "[agent].locale");
  }

  const profile = parseProfileConfig(parsed.profile);
  // These sections used to cross into typed config by cast alone, so a
  // zero, negative or wrongly-typed value reached the code (zero
  // max_concurrent_runs meant nothing scheduled ever ran). Each value is
  // checked here first; the casts below then describe checked data.
  checkOperationalSections(parsed);
  const directories = (parsed.directories ?? {}) as TomlDirectoriesConfig;
  const tools = (parsed.tools ?? {}) as TomlToolsConfig;
  const providers = (parsed.providers ?? {}) as TomlProvidersConfig;
  const aliases = parseAliases(parsed.aliases as Record<string, unknown> | undefined);
  const scheduler = (parsed.scheduler ?? {}) as TomlSchedulerConfig;
  const rawMemory = (parsed.memory ?? {}) as Record<string, unknown>;

  let compression: TomlMemoryCompressionConfig | undefined;
  if (rawMemory.compression !== undefined) {
    const rawCompression = rawMemory.compression as Record<string, unknown>;
    compression = {};
    if (typeof rawCompression.enabled === "boolean") compression.enabled = rawCompression.enabled;
    if (typeof rawCompression.model_alias === "string")
      compression.model_alias = rawCompression.model_alias;
    if (rawCompression.hot_buffer_size !== undefined) {
      const settingValue = rawCompression.hot_buffer_size;
      if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
        throw new Error(
          `[memory.compression] hot_buffer_size must be a non-negative integer, got ${String(settingValue)}`,
        );
      }
      compression.hot_buffer_size = settingValue;
    }
  }

  // Light validation of [memory.consolidation].threshold_pct — operators
  // who set this need it to be a percentage, and a bad value would
  // silently produce garbage thresholds. Other consolidation fields
  // continue to flow through the cast unchanged.
  const rawConsolidation = rawMemory.consolidation as Record<string, unknown> | undefined;
  if (rawConsolidation?.threshold_pct !== undefined) {
    const pct = rawConsolidation.threshold_pct;
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct <= 0 || pct > 100) {
      throw new Error(
        `[memory.consolidation].threshold_pct must be a number in (0, 100], got ${JSON.stringify(pct)}`,
      );
    }
  }

  // Validate the [memory.long_term] rollup knobs (M42.3). Bad values fail loudly
  // at startup rather than producing a nonsensical keep-window or graduation
  // threshold; max_size_kb continues to flow through the cast unchanged.
  const rawLongTerm = rawMemory.long_term as Record<string, unknown> | undefined;
  if (rawLongTerm?.max_daily_files !== undefined) {
    const settingValue = rawLongTerm.max_daily_files;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[memory.long_term].max_daily_files must be a positive integer, got ${String(settingValue)}`,
      );
    }
  }
  if (rawLongTerm?.decant_batch_size !== undefined) {
    const settingValue = rawLongTerm.decant_batch_size;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[memory.long_term].decant_batch_size must be a positive integer, got ${String(settingValue)}`,
      );
    }
  }
  if (rawLongTerm?.misc_promote_bullets !== undefined) {
    const settingValue = rawLongTerm.misc_promote_bullets;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[memory.long_term].misc_promote_bullets must be a positive integer, got ${String(settingValue)}`,
      );
    }
  }
  // Memory catalog knobs (M49). recent_dailies_days may be 0 (no dailies inline).
  for (const key of ["pin_budget_tokens", "topic_max_tokens"] as const) {
    const settingValue = rawLongTerm?.[key];
    if (
      settingValue !== undefined &&
      (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1)
    ) {
      throw new Error(
        `[memory.long_term].${key} must be a positive integer, got ${String(settingValue)}`,
      );
    }
  }
  if (rawLongTerm?.recent_dailies_days !== undefined) {
    const settingValue = rawLongTerm.recent_dailies_days;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[memory.long_term].recent_dailies_days must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
  }

  const rawCore = rawMemory.core as Record<string, unknown> | undefined;
  if (rawCore?.max_tokens !== undefined) {
    const settingValue = rawCore.max_tokens;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[memory.core].max_tokens must be a positive integer, got ${String(settingValue)}`,
      );
    }
  }

  const memory: TomlMemoryConfig = {
    strategy: typeof rawMemory.strategy === "string" ? rawMemory.strategy : undefined,
    consolidation: (rawMemory.consolidation ?? undefined) as
      TomlMemoryConsolidationConfig | undefined,
    compression,
    short_term: (rawMemory.short_term ?? undefined) as TomlMemoryShortTermConfig | undefined,
    core: (rawMemory.core ?? undefined) as TomlMemoryCoreConfig | undefined,
    long_term: (rawMemory.long_term ?? undefined) as TomlMemoryLongTermConfig | undefined,
    dream: (rawMemory.dream ?? undefined) as TomlMemoryDreamConfig | undefined,
  };

  const rawTasks = (parsed.tasks ?? {}) as Record<string, unknown>;
  const rawCadence = rawTasks.default_iteration_cadence_seconds;
  if (
    rawCadence !== undefined &&
    (typeof rawCadence !== "number" || !Number.isFinite(rawCadence))
  ) {
    throw new Error(
      `[tasks] default_iteration_cadence_seconds must be a finite number, got ${typeof rawCadence}`,
    );
  }
  if (typeof rawCadence === "number" && rawCadence < 10) {
    throw new Error(`[tasks] default_iteration_cadence_seconds must be >= 10, got ${rawCadence}`);
  }
  const tasks: TomlTasksConfig = {
    workspace_root:
      typeof rawTasks.workspace_root === "string" ? rawTasks.workspace_root : undefined,
    default_iteration_cadence_seconds: typeof rawCadence === "number" ? rawCadence : undefined,
  };

  const rawChat = (parsed.chat ?? {}) as Record<string, unknown>;
  if (rawChat.socket_path !== undefined && typeof rawChat.socket_path !== "string") {
    throw new Error(`[chat].socket_path must be a string, got ${typeof rawChat.socket_path}.`);
  }
  if (rawChat.socket_group !== undefined && typeof rawChat.socket_group !== "string") {
    throw new Error(`[chat].socket_group must be a string, got ${typeof rawChat.socket_group}.`);
  }
  if (
    rawChat.show_program_conversations !== undefined &&
    typeof rawChat.show_program_conversations !== "boolean"
  ) {
    throw new Error(
      `[chat].show_program_conversations must be a boolean, got ${typeof rawChat.show_program_conversations}.`,
    );
  }
  if (
    rawChat.max_tool_rounds !== undefined &&
    (typeof rawChat.max_tool_rounds !== "number" ||
      !Number.isInteger(rawChat.max_tool_rounds) ||
      rawChat.max_tool_rounds < 1)
  ) {
    throw new Error(
      `[chat].max_tool_rounds must be a positive whole number, got ${String(rawChat.max_tool_rounds)}.`,
    );
  }
  const chat: TomlChatConfig = {
    auto_title_after_turns:
      typeof rawChat.auto_title_after_turns === "number"
        ? rawChat.auto_title_after_turns
        : undefined,
    auto_title_model:
      typeof rawChat.auto_title_model === "string" ? rawChat.auto_title_model : undefined,
    max_tool_rounds:
      typeof rawChat.max_tool_rounds === "number" ? rawChat.max_tool_rounds : undefined,
    show_program_conversations:
      typeof rawChat.show_program_conversations === "boolean"
        ? rawChat.show_program_conversations
        : undefined,
    show_monologue_conversations: parseOptionalBoolean(
      rawChat.show_monologue_conversations,
      "[chat] show_monologue_conversations",
    ),
    since_previous_minutes:
      rawChat.since_previous_minutes === undefined
        ? undefined
        : parsePositiveInteger(rawChat.since_previous_minutes, "[chat] since_previous_minutes"),
    socket_path: typeof rawChat.socket_path === "string" ? rawChat.socket_path : undefined,
    socket_group: typeof rawChat.socket_group === "string" ? rawChat.socket_group : undefined,
    operators:
      rawChat.operators === undefined
        ? undefined
        : parseOperatorLogins(rawChat.operators, "[chat] operators"),
  };

  const rawCapture = (parsed.capture ?? {}) as Record<string, unknown>;
  const capture: TomlCaptureConfig = {};
  if (rawCapture.iterations !== undefined) {
    if (typeof rawCapture.iterations !== "boolean") {
      throw new Error(
        `[capture] iterations must be a boolean, got ${typeof rawCapture.iterations}`,
      );
    }
    capture.iterations = rawCapture.iterations;
  }
  if (rawCapture.triggers !== undefined) {
    if (typeof rawCapture.triggers !== "boolean") {
      throw new Error(`[capture] triggers must be a boolean, got ${typeof rawCapture.triggers}`);
    }
    capture.triggers = rawCapture.triggers;
  }

  const gateways = parseGatewaysConfig(parsed.gateways);
  const secrets = parseSecretsConfig(parsed.secrets);
  const mcp = parseMcpConfig(parsed.mcp);
  const monologue = parseMonologueConfig(parsed.monologue);
  const daydream = parseDaydreamConfig(parsed.daydream);
  const activity = parseActivityConfig(parsed.activity);
  const vault = parseVaultConfig(parsed.vault);
  const housekeeping = parseHousekeepingConfig(parsed.housekeeping);
  const backup = parseBackupConfig(parsed.backup);
  assertBackupTargetHasDir(housekeeping, backup);
  const hub = parseHubConfig(parsed.hub);
  const components = parseComponentsConfig(parsed.components);
  const uploads = parseUploadsConfig(parsed.uploads);
  const attachments = parseAttachmentsConfig(parsed.attachments);
  const forms = parseFormsConfig(parsed.forms);
  const contextToc = parseContextTocConfig(parsed.context_toc);
  const http = parseHttpConfig(parsed.http);
  const database = parseDatabaseConfig(parsed.database);
  const log = parseLogConfig(parsed.log);

  return {
    agent,
    profile,
    directories,
    tools,
    providers,
    aliases,
    scheduler,
    memory,
    tasks,
    chat,
    capture,
    gateways,
    secrets,
    mcp,
    monologue,
    daydream,
    activity,
    vault,
    housekeeping,
    backup,
    hub,
    components,
    uploads,
    attachments,
    forms,
    context_toc: contextToc,
    http,
    database,
    log,
  };
}

/**
 * Parse and validate the `[mcp]` section, including the `[[mcp.servers]]`
 * array-of-tables. Fails loudly on bad values per the house "no silent
 * fallback" rule.
 */
function parseMcpConfig(raw: unknown): TomlMcpConfig {
  if (raw === undefined) return { servers: [] };
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[mcp] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;

  const result: TomlMcpConfig = { servers: [] };

  if (section.health_check_interval_seconds !== undefined) {
    const settingValue = section.health_check_interval_seconds;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 60) {
      throw new Error(
        `[mcp] health_check_interval_seconds must be an integer >= 60, got ${String(settingValue)}`,
      );
    }
    result.health_check_interval_seconds = settingValue;
  }

  if (section.request_timeout_seconds !== undefined) {
    const settingValue = section.request_timeout_seconds;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[mcp] request_timeout_seconds must be an integer >= 1, got ${String(settingValue)}`,
      );
    }
    result.request_timeout_seconds = settingValue;
  }

  if (section.servers !== undefined) {
    if (!Array.isArray(section.servers)) {
      throw new Error(`[[mcp.servers]] must be an array of tables, got ${typeof section.servers}`);
    }
    const seen = new Set<string>();
    section.servers.forEach((entry, index) => {
      if (typeof entry !== "object" || entry === null) {
        throw new Error(`[[mcp.servers]] entry ${index} must be a table`);
      }
      const server = entry as Record<string, unknown>;

      if (typeof server.name !== "string" || server.name.trim().length === 0) {
        throw new Error(`[[mcp.servers]] entry ${index} requires a non-empty string 'name'`);
      }
      const name = server.name.trim();
      if (seen.has(name)) {
        throw new Error(`[[mcp.servers]] duplicate server name "${name}"`);
      }
      seen.add(name);

      if (typeof server.url !== "string" || !/^https?:\/\//.test(server.url)) {
        throw new Error(
          `[[mcp.servers]] server "${name}" requires an http(s) 'url', got ${String(server.url)}`,
        );
      }

      if (server.enabled !== undefined && typeof server.enabled !== "boolean") {
        throw new Error(
          `[[mcp.servers]] server "${name}" 'enabled' must be a boolean, got ${typeof server.enabled}`,
        );
      }

      result.servers.push({
        name,
        url: server.url,
        enabled: server.enabled === undefined ? true : server.enabled,
      });
    });
  }

  return result;
}

/** An optional boolean key: absent is `undefined`, anything but a boolean throws. */
function parseOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`${label} must be a boolean, got ${typeof value}`);
  }
  return value;
}

/**
 * Parse and validate the `[monologue]` section (M50). Every cap is a positive
 * integer; anything else fails loudly at startup.
 */
function parseMonologueConfig(raw: unknown): TomlMonologueConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[monologue] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlMonologueConfig = {};

  if (section.enabled !== undefined) {
    if (typeof section.enabled !== "boolean") {
      throw new Error(`[monologue] enabled must be a boolean, got ${typeof section.enabled}`);
    }
    result.enabled = section.enabled;
  }

  const positiveIntegerKeys = [
    "note_max_tokens",
    "notes_per_conversation_per_day",
    "max_pending_notes",
  ] as const;
  for (const key of positiveIntegerKeys) {
    const settingValue = section[key];
    if (settingValue === undefined) continue;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(`[monologue] ${key} must be a positive integer, got ${String(settingValue)}`);
    }
    result[key] = settingValue;
  }

  return result;
}

const DAYDREAM_KEYS = [
  "enabled",
  "idle_minutes",
  "min_gap_minutes",
  "max_per_day",
  "window",
  "periods",
];
/** The flat single-period keys, which `periods` replaces. */
const DAYDREAM_FLAT_PERIOD_KEYS = ["window", "idle_minutes", "min_gap_minutes"];
const DAYDREAM_PERIOD_KEYS = ["window", "idle_minutes", "min_gap_minutes"];

/** A positive integer, or a startup failure naming where it came from. */
function parsePositiveInteger(value: unknown, label: string): number {
  const isPositiveInteger = typeof value === "number" && Number.isInteger(value) && value >= 1;
  if (!isPositiveInteger) {
    throw new Error(`${label} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

/** A window string that parses, or a startup failure naming where it came from. */
function parseWindowText(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string, got ${typeof value}`);
  }
  try {
    parseDaydreamWindow(value);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${label} is invalid: ${reason}`, { cause: err });
  }
  return value;
}

/**
 * Parse `[[daydream.periods]]` (M50.2). Every period needs all three keys,
 * unknown keys are refused, and no two periods may share a minute.
 */
function parseDaydreamPeriods(raw: unknown): TomlDaydreamPeriodConfig[] {
  if (!Array.isArray(raw)) {
    throw new Error(`[daydream] periods must be an array of tables ([[daydream.periods]])`);
  }
  if (raw.length === 0) {
    throw new Error(`[daydream] periods is empty: give at least one period, or leave it out`);
  }

  const periods = raw.map((entry: unknown, index: number): TomlDaydreamPeriodConfig => {
    const label = `[[daydream.periods]] #${index + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${label} must be a table, got ${typeof entry}`);
    }
    const table = entry as Record<string, unknown>;

    const unknownKeys = Object.keys(table).filter((key) => !DAYDREAM_PERIOD_KEYS.includes(key));
    if (unknownKeys.length > 0) {
      throw new Error(
        `${label} has unknown key(s): ${unknownKeys.join(", ")}. Expected: ${DAYDREAM_PERIOD_KEYS.join(", ")}`,
      );
    }
    const missingKeys = DAYDREAM_PERIOD_KEYS.filter((key) => table[key] === undefined);
    if (missingKeys.length > 0) {
      throw new Error(`${label} is missing ${missingKeys.join(", ")}`);
    }

    return {
      window: parseWindowText(table.window, `${label} window`),
      idle_minutes: parsePositiveInteger(table.idle_minutes, `${label} idle_minutes`),
      min_gap_minutes: parsePositiveInteger(table.min_gap_minutes, `${label} min_gap_minutes`),
    };
  });

  assertPeriodsDoNotOverlap(periods.map(toDaydreamPeriod));
  return periods;
}

/** A parsed TOML period as the timer's typed period. */
export function toDaydreamPeriod(period: TomlDaydreamPeriodConfig): DaydreamPeriod {
  return {
    window: parseDaydreamWindow(period.window),
    windowText: period.window,
    idleMinutes: period.idle_minutes,
    minGapMinutes: period.min_gap_minutes,
  };
}

/**
 * The daydream periods a parsed `[daydream]` section means. `periods` when
 * given; otherwise the flat keys (or their defaults) as one period, which is
 * how every config before M50.2 keeps working unchanged.
 */
export function resolveDaydreamPeriods(section: TomlDaydreamConfig): DaydreamPeriod[] {
  if (section.periods !== undefined) return section.periods.map(toDaydreamPeriod);
  const onlyPeriod: TomlDaydreamPeriodConfig = {
    window: section.window ?? DAYDREAM_DEFAULTS.WINDOW,
    idle_minutes: section.idle_minutes ?? DAYDREAM_DEFAULTS.IDLE_MINUTES,
    min_gap_minutes: section.min_gap_minutes ?? DAYDREAM_DEFAULTS.MIN_GAP_MINUTES,
  };
  return [toDaydreamPeriod(onlyPeriod)];
}

/**
 * Parse and validate the `[daydream]` section (M50.1, M50.2). Counts are
 * positive integers, windows must parse, periods may not overlap, and the
 * flat keys can't be mixed with `periods`; anything else, including an
 * unknown key, fails loudly at startup.
 */
function parseDaydreamConfig(raw: unknown): TomlDaydreamConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[daydream] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlDaydreamConfig = {};

  const unknownKeys = Object.keys(section).filter((key) => !DAYDREAM_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `[daydream] has unknown key(s): ${unknownKeys.join(", ")}. Expected: ${DAYDREAM_KEYS.join(", ")}`,
    );
  }
  if (section.periods !== undefined) {
    const mixedKeys = DAYDREAM_FLAT_PERIOD_KEYS.filter((key) => section[key] !== undefined);
    if (mixedKeys.length > 0) {
      throw new Error(
        `[daydream] sets both periods and ${mixedKeys.join(", ")}: with [[daydream.periods]], ` +
          `each period carries its own window, idle_minutes and min_gap_minutes`,
      );
    }
    result.periods = parseDaydreamPeriods(section.periods);
  }

  if (section.enabled !== undefined) {
    if (typeof section.enabled !== "boolean") {
      throw new Error(`[daydream] enabled must be a boolean, got ${typeof section.enabled}`);
    }
    result.enabled = section.enabled;
  }

  const positiveIntegerKeys = ["idle_minutes", "min_gap_minutes", "max_per_day"] as const;
  for (const key of positiveIntegerKeys) {
    const settingValue = section[key];
    if (settingValue === undefined) continue;
    result[key] = parsePositiveInteger(settingValue, `[daydream] ${key}`);
  }

  if (section.window !== undefined) {
    result.window = parseWindowText(section.window, `[daydream] window`);
  }

  return result;
}

/**
 * Parse and validate the `[activity]` section (M39). Both consumers (the
 * hook command and the MQTT publisher) are optional; absence of their key
 * config disables them. Fails loudly on bad values per the house rule.
 */
function parseActivityConfig(raw: unknown): TomlActivityConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[activity] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlActivityConfig = {};

  if (section.hook !== undefined) {
    if (typeof section.hook !== "string" || section.hook.trim().length === 0) {
      throw new Error(
        `[activity] hook must be a non-empty string path, got ${String(section.hook)}`,
      );
    }
    result.hook = section.hook;
  }

  if (section.hook_timeout_ms !== undefined) {
    const settingValue = section.hook_timeout_ms;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[activity] hook_timeout_ms must be an integer >= 1, got ${String(settingValue)}`,
      );
    }
    result.hook_timeout_ms = settingValue;
  }

  if (section.mqtt !== undefined) {
    if (typeof section.mqtt !== "object" || section.mqtt === null) {
      throw new Error(`[activity.mqtt] must be a table, got ${typeof section.mqtt}`);
    }
    const mqtt = section.mqtt as Record<string, unknown>;
    const out: TomlActivityMqttConfig = {};

    for (const key of ["broker_url", "username", "password", "topic_prefix"] as const) {
      if (mqtt[key] !== undefined) {
        if (typeof mqtt[key] !== "string") {
          throw new Error(`[activity.mqtt] ${key} must be a string, got ${typeof mqtt[key]}`);
        }
        out[key] = mqtt[key] as string;
      }
    }

    if (mqtt.qos !== undefined) {
      const qos = mqtt.qos;
      if (qos !== 0 && qos !== 1 && qos !== 2) {
        throw new Error(`[activity.mqtt] qos must be 0, 1, or 2, got ${String(qos)}`);
      }
      out.qos = qos;
    }

    result.mqtt = out;
  }

  return result;
}

function parseVaultConfig(raw: unknown): TomlVaultConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[vault] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlVaultConfig = {};

  if (section.retention_days !== undefined) {
    const settingValue = section.retention_days;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[vault] retention_days must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.retention_days = settingValue;
  }

  if (section.min_keep !== undefined) {
    const settingValue = section.min_keep;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[vault] min_keep must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.min_keep = settingValue;
  }

  return result;
}

function parseHousekeepingConfig(raw: unknown): TomlHousekeepingConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[housekeeping] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlHousekeepingConfig = {};

  if (section.enabled !== undefined) {
    if (typeof section.enabled !== "boolean") {
      throw new Error(`[housekeeping] enabled must be a boolean, got ${typeof section.enabled}`);
    }
    result.enabled = section.enabled;
  }

  if (section.model !== undefined) {
    if (typeof section.model !== "string" || section.model.trim().length === 0) {
      throw new Error(
        `[housekeeping] model must be a non-empty string, got ${String(section.model)}`,
      );
    }
    result.model = section.model;
  }

  if (section.temperature !== undefined) {
    const settingValue = section.temperature;
    if (
      typeof settingValue !== "number" ||
      !Number.isFinite(settingValue) ||
      settingValue < 0 ||
      settingValue > 2
    ) {
      throw new Error(
        `[housekeeping] temperature must be a number in [0, 2], got ${String(settingValue)}`,
      );
    }
    result.temperature = settingValue;
  }

  if (section.max_tokens !== undefined) {
    const settingValue = section.max_tokens;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[housekeeping] max_tokens must be a positive integer, got ${String(settingValue)}`,
      );
    }
    result.max_tokens = settingValue;
  }

  if (section.min_dream_sections !== undefined) {
    const settingValue = section.min_dream_sections;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] min_dream_sections must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.min_dream_sections = settingValue;
  }

  if (section.targets !== undefined) {
    const settingValue = section.targets;
    if (!Array.isArray(settingValue) || settingValue.some((target) => typeof target !== "string")) {
      throw new Error(
        `[housekeeping] targets must be an array of strings, got ${String(settingValue)}`,
      );
    }
    const known = [
      "bios",
      "core",
      "long_term",
      "conversations",
      "programs",
      "shell_output",
      "captures",
      "self_notes",
      "tempfiles",
      BACKUP_DEFAULTS.HOUSEKEEPING_TARGET,
      COMPONENTS_DEFAULTS.HOUSEKEEPING_TARGET,
    ];
    for (const target of settingValue as string[]) {
      if (!known.includes(target)) {
        throw new Error(
          `[housekeeping] targets contains unknown domain "${target}" (known: ${known.join(", ")})`,
        );
      }
    }
    result.targets = settingValue as string[];
  }

  if (section.ephemeral_conversation_retention_days !== undefined) {
    const settingValue = section.ephemeral_conversation_retention_days;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] ephemeral_conversation_retention_days must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.ephemeral_conversation_retention_days = settingValue;
  }

  if (section.monologue_retention_days !== undefined) {
    const settingValue = section.monologue_retention_days;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] monologue_retention_days must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.monologue_retention_days = settingValue;
  }

  if (section.self_notes_retention_days !== undefined) {
    const settingValue = section.self_notes_retention_days;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] self_notes_retention_days must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.self_notes_retention_days = settingValue;
  }

  if (section.terminal_program_retention_days !== undefined) {
    const settingValue = section.terminal_program_retention_days;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] terminal_program_retention_days must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.terminal_program_retention_days = settingValue;
  }

  if (section.shell_output_retention_hours !== undefined) {
    const settingValue = section.shell_output_retention_hours;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] shell_output_retention_hours must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.shell_output_retention_hours = settingValue;
  }

  if (section.capture_retention_hours !== undefined) {
    const settingValue = section.capture_retention_hours;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] capture_retention_hours must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.capture_retention_hours = settingValue;
  }

  if (section.tempfiles_retention_hours !== undefined) {
    const settingValue = section.tempfiles_retention_hours;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] tempfiles_retention_hours must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.tempfiles_retention_hours = settingValue;
  }

  if (section.core_min_growth_tokens !== undefined) {
    const settingValue = section.core_min_growth_tokens;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 0) {
      throw new Error(
        `[housekeeping] core_min_growth_tokens must be a non-negative integer, got ${String(settingValue)}`,
      );
    }
    result.core_min_growth_tokens = settingValue;
  }

  if (section.rollup_max_tokens !== undefined) {
    const settingValue = section.rollup_max_tokens;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[housekeeping] rollup_max_tokens must be a positive integer, got ${String(settingValue)}`,
      );
    }
    result.rollup_max_tokens = settingValue;
  }

  return result;
}

/** A list of non-empty strings, or throw naming the key. */
// ── Operational section checks ──────────────────────────────────

/**
 * Largest timer interval Node accepts, in seconds (setTimeout/setInterval
 * take a signed 32-bit millisecond count). A larger value would fire at
 * once instead of never.
 */
const MAX_TIMER_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

interface NumberRule {
  isInteger: boolean;
  min: number;
  max?: number;
}

const positiveInteger: NumberRule = { isInteger: true, min: 1 };
const nonNegativeInteger: NumberRule = { isInteger: true, min: 0 };
const timerSeconds = (min: number): NumberRule => ({
  isInteger: true,
  min,
  max: MAX_TIMER_SECONDS,
});

/** The section as a table, or undefined when absent. Throws on any other type. */
function sectionTable(value: unknown, name: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const isTable = typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isTable) throw new Error(`${name} must be a table, got ${JSON.stringify(value)}`);
  return value as Record<string, unknown>;
}

/** Each listed key, when set, must be a number obeying its rule. */
function checkNumbers(
  section: Record<string, unknown> | undefined,
  name: string,
  rules: Record<string, NumberRule>,
): void {
  if (section === undefined) return;
  for (const [key, rule] of Object.entries(rules)) {
    const value = section[key];
    if (value === undefined) continue;
    const isNumber = typeof value === "number" && Number.isFinite(value);
    const isRightKind = isNumber && (!rule.isInteger || Number.isInteger(value));
    const isInRange =
      isRightKind && value >= rule.min && (rule.max === undefined || value <= rule.max);
    if (!isInRange) {
      const kind = rule.isInteger ? "a whole number" : "a number";
      const range = rule.max === undefined ? `>= ${rule.min}` : `${rule.min} to ${rule.max}`;
      throw new Error(`${name} ${key} must be ${kind}, ${range}; got ${JSON.stringify(value)}`);
    }
  }
}

/** Each listed key, when set, must be a string. */
function checkStrings(
  section: Record<string, unknown> | undefined,
  name: string,
  keys: readonly string[],
): void {
  if (section === undefined) return;
  for (const key of keys) {
    const value = section[key];
    if (value !== undefined && typeof value !== "string") {
      throw new Error(`${name} ${key} must be a string, got ${JSON.stringify(value)}`);
    }
  }
}

/**
 * Check the sections whose values the rest of the parser passes through by
 * cast: [scheduler], [tools], [directories] and the [memory] subsections.
 */
function checkOperationalSections(parsed: Record<string, unknown>): void {
  const scheduler = sectionTable(parsed.scheduler, "[scheduler]");
  checkNumbers(scheduler, "[scheduler]", {
    fallback_tick_seconds: timerSeconds(1),
    max_concurrent_runs: positiveInteger,
    candidate_budget_per_tick: positiveInteger,
    shutdown_grace_seconds: timerSeconds(0),
    trigger_retry_limit: nonNegativeInteger,
    trigger_retry_backoff_seconds: timerSeconds(0),
  });

  const tools = sectionTable(parsed.tools, "[tools]");
  if (tools?.enabled !== undefined) parseNonEmptyStringList(tools.enabled, "[tools] enabled");
  const toolDefaults = sectionTable(tools?.defaults, "[tools.defaults]");
  checkNumbers(toolDefaults, "[tools.defaults]", { timeout_seconds: timerSeconds(1) });

  const directories = sectionTable(parsed.directories, "[directories]");
  checkStrings(directories, "[directories]", Object.keys(directories ?? {}));

  const memory = sectionTable(parsed.memory, "[memory]");
  const consolidation = sectionTable(memory?.consolidation, "[memory.consolidation]");
  checkStrings(consolidation, "[memory.consolidation]", ["model_alias"]);
  checkNumbers(consolidation, "[memory.consolidation]", {
    temperature: { isInteger: false, min: 0, max: 2 },
    threshold_tokens: positiveInteger,
    target_pct: { isInteger: false, min: 1, max: 100 },
    min_keep_turns: nonNegativeInteger,
    idle_timeout_minutes: positiveInteger,
  });
  const shortTerm = sectionTable(memory?.short_term, "[memory.short_term]");
  checkNumbers(shortTerm, "[memory.short_term]", {
    max_age_hours: { isInteger: false, min: 0 },
    max_size_kb: positiveInteger,
  });
  const longTerm = sectionTable(memory?.long_term, "[memory.long_term]");
  checkNumbers(longTerm, "[memory.long_term]", { max_size_kb: positiveInteger });
  sectionTable(memory?.core, "[memory.core]");
  const dream = sectionTable(memory?.dream, "[memory.dream]");
  checkStrings(dream, "[memory.dream]", ["schedule"]);
  checkNumbers(dream, "[memory.dream]", { emergency_threshold_kb: positiveInteger });
}

/** A list of POSIX logins; an empty list is allowed (nobody). */
function parseOperatorLogins(value: unknown, key: string): string[] {
  if (Array.isArray(value) && value.length === 0) return [];
  return parseNonEmptyStringList(value, key).map((login) => login.trim());
}

function parseNonEmptyStringList(value: unknown, key: string): string[] {
  const isStringList =
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry.trim().length > 0);
  if (!isStringList) {
    throw new Error(`${key} must be an array of non-empty strings, got ${String(value)}`);
  }
  return value as string[];
}

function parseHubConfig(raw: unknown): TomlHubConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[hub] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlHubConfig = {};

  if (section.url !== undefined) {
    const isHttpUrl = typeof section.url === "string" && /^https?:\/\/[^/\s]+/.test(section.url);
    if (!isHttpUrl) {
      throw new Error(`[hub] url must be an http(s) address, got ${String(section.url)}`);
    }
    result.url = section.url as string;
  }

  if (section.token_secret !== undefined) {
    if (typeof section.token_secret !== "string" || section.token_secret.trim().length === 0) {
      throw new Error(
        `[hub] token_secret must be a non-empty string, got ${String(section.token_secret)}`,
      );
    }
    result.token_secret = section.token_secret;
  }

  return result;
}

function parseComponentsConfig(raw: unknown): TomlComponentsConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[components] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlComponentsConfig = {};

  if (section.cache_keep !== undefined) {
    const settingValue = section.cache_keep;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[components] cache_keep must be a positive integer, got ${String(settingValue)}`,
      );
    }
    result.cache_keep = settingValue;
  }

  return result;
}

const UPLOADS_KEYS = [
  "enabled",
  "max_bytes",
  "extensions",
  "scan",
  "reminder_hours",
  "reminder_max_messages",
];

/**
 * Parse and validate `[uploads]` (M55). Unknown keys are rejected, so a typo
 * in a setting that guards what reaches the agent's home fails at startup.
 */
function parseUploadsConfig(raw: unknown): TomlUploadsConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`[uploads] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;

  const unknownKeys = Object.keys(section).filter((key) => !UPLOADS_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `[uploads] has unknown key(s): ${unknownKeys.join(", ")}. Expected: ${UPLOADS_KEYS.join(", ")}`,
    );
  }

  const result: TomlUploadsConfig = {};

  if (section.enabled !== undefined) {
    if (typeof section.enabled !== "boolean") {
      throw new Error(`[uploads] enabled must be a boolean, got ${typeof section.enabled}`);
    }
    result.enabled = section.enabled;
  }

  if (section.max_bytes !== undefined) {
    const maxBytes = parsePositiveInteger(section.max_bytes, "[uploads] max_bytes");
    if (maxBytes > UPLOAD_LIMITS.MAX_BYTES_CEILING) {
      throw new Error(
        `[uploads] max_bytes must be at most ${UPLOAD_LIMITS.MAX_BYTES_CEILING} (64 MiB), got ${maxBytes}`,
      );
    }
    result.max_bytes = maxBytes;
  }

  if (section.extensions !== undefined) {
    const extensions = parseNonEmptyStringList(section.extensions, "[uploads] extensions");
    if (extensions.length === 0) {
      throw new Error(
        "[uploads] extensions is empty: list at least one type, or set [uploads] enabled = false",
      );
    }
    for (const extension of extensions) {
      const isPlainExtension = /^[a-z0-9]+$/.test(extension);
      if (!isPlainExtension) {
        throw new Error(
          `[uploads] extensions entries must be lower-case letters and digits with no dot, got "${extension}"`,
        );
      }
    }
    result.extensions = extensions;
  }

  if (section.scan !== undefined) {
    const isKnownScanner = UPLOAD_SCANNERS.some((scanner) => scanner === section.scan);
    if (!isKnownScanner) {
      throw new Error(
        `[uploads] scan must be one of ${UPLOAD_SCANNERS.join(", ")}, got ${String(section.scan)}`,
      );
    }
    result.scan = section.scan as UploadScanner;
  }

  if (section.reminder_hours !== undefined) {
    result.reminder_hours = parsePositiveInteger(
      section.reminder_hours,
      "[uploads] reminder_hours",
    );
  }

  if (section.reminder_max_messages !== undefined) {
    result.reminder_max_messages = parsePositiveInteger(
      section.reminder_max_messages,
      "[uploads] reminder_max_messages",
    );
  }

  return result;
}

const FORMS_KEYS = ["enabled", "expiry_minutes"];

/** Parse and validate `[forms]`. Unknown keys are rejected. */
function parseFormsConfig(raw: unknown): TomlFormsConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`[forms] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(section).filter((key) => !FORMS_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `[forms] has unknown key(s): ${unknownKeys.join(", ")}. Expected: ${FORMS_KEYS.join(", ")}`,
    );
  }
  const result: TomlFormsConfig = {};
  if (section.enabled !== undefined) {
    if (typeof section.enabled !== "boolean") {
      throw new Error(`[forms] enabled must be a boolean, got ${typeof section.enabled}`);
    }
    result.enabled = section.enabled;
  }
  if (section.expiry_minutes !== undefined) {
    const minutes = parsePositiveInteger(section.expiry_minutes, "[forms] expiry_minutes");
    if (minutes > FORMS_DEFAULTS.EXPIRY_MINUTES_CEILING) {
      throw new Error(
        `[forms] expiry_minutes must be at most ${FORMS_DEFAULTS.EXPIRY_MINUTES_CEILING} (a week), got ${minutes}`,
      );
    }
    result.expiry_minutes = minutes;
  }
  return result;
}

const ATTACHMENTS_KEYS = [
  "enabled",
  "max_bytes",
  "retention_days",
  "max_per_conversation",
  "extensions",
];

/**
 * Parse and validate `[attachments]` (M59). Unknown keys are rejected, and so
 * is an extension with no MIME type in `ATTACHMENT_MIME_TYPES`: there'd be no
 * type to tell the client.
 */
function parseAttachmentsConfig(raw: unknown): TomlAttachmentsConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`[attachments] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;

  const unknownKeys = Object.keys(section).filter((key) => !ATTACHMENTS_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `[attachments] has unknown key(s): ${unknownKeys.join(", ")}. Expected: ${ATTACHMENTS_KEYS.join(", ")}`,
    );
  }

  const result: TomlAttachmentsConfig = {};

  if (section.enabled !== undefined) {
    if (typeof section.enabled !== "boolean") {
      throw new Error(`[attachments] enabled must be a boolean, got ${typeof section.enabled}`);
    }
    result.enabled = section.enabled;
  }

  if (section.max_bytes !== undefined) {
    const maxBytes = parsePositiveInteger(section.max_bytes, "[attachments] max_bytes");
    if (maxBytes > ATTACHMENT_LIMITS.MAX_BYTES_CEILING) {
      throw new Error(
        `[attachments] max_bytes must be at most ${ATTACHMENT_LIMITS.MAX_BYTES_CEILING} (64 MiB), got ${maxBytes}`,
      );
    }
    result.max_bytes = maxBytes;
  }

  if (section.retention_days !== undefined) {
    result.retention_days = parsePositiveInteger(
      section.retention_days,
      "[attachments] retention_days",
    );
  }

  if (section.max_per_conversation !== undefined) {
    result.max_per_conversation = parsePositiveInteger(
      section.max_per_conversation,
      "[attachments] max_per_conversation",
    );
  }

  if (section.extensions !== undefined) {
    const extensions = parseNonEmptyStringList(section.extensions, "[attachments] extensions");
    if (extensions.length === 0) {
      throw new Error(
        "[attachments] extensions is empty: list at least one type, or set [attachments] enabled = false",
      );
    }
    for (const extension of extensions) {
      if (!isKnownAttachmentExtension(extension)) {
        throw new Error(
          `[attachments] extensions: "${extension}" isn't a type Sycamore can attach. ` +
            `Known: ${Object.keys(ATTACHMENT_MIME_TYPES).join(", ")}`,
        );
      }
    }
    result.extensions = extensions;
  }

  return result;
}

function parseBackupConfig(raw: unknown): TomlBackupConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[backup] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlBackupConfig = {};

  if (section.dir !== undefined) {
    if (typeof section.dir !== "string" || section.dir.trim().length === 0) {
      throw new Error(`[backup] dir must be a non-empty string, got ${String(section.dir)}`);
    }
    result.dir = section.dir;
  }

  if (section.extra_dirs !== undefined) {
    result.extra_dirs = parseNonEmptyStringList(section.extra_dirs, "[backup] extra_dirs");
  }

  if (section.excludes !== undefined) {
    result.excludes = parseNonEmptyStringList(section.excludes, "[backup] excludes");
  }

  if (section.snapshot_max_days !== undefined) {
    const settingValue = section.snapshot_max_days;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[backup] snapshot_max_days must be a positive integer, got ${String(settingValue)}`,
      );
    }
    result.snapshot_max_days = settingValue;
  }

  return result;
}

/**
 * Scheduled backups with nowhere to put them are a misconfiguration, not a
 * quiet no-op: listing the `backup` housekeeping target needs `[backup] dir`.
 */
function assertBackupTargetHasDir(
  housekeeping: TomlHousekeepingConfig,
  backup: TomlBackupConfig,
): void {
  const isBackupTargetListed = (housekeeping.targets ?? []).includes(
    BACKUP_DEFAULTS.HOUSEKEEPING_TARGET,
  );
  if (isBackupTargetListed && backup.dir === undefined) {
    throw new Error(
      `[housekeeping] targets includes "${BACKUP_DEFAULTS.HOUSEKEEPING_TARGET}" but [backup] dir is not set. ` +
        "Set [backup] dir, or remove the target.",
    );
  }
}

const PROFILE_KEYS: readonly string[] = ["display_name", "tagline", "accent_color", "avatar"];
const ACCENT_COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;
const LINE_BREAK_PATTERN = /[\r\n]/;

/**
 * Parse one `[profile]` text field: a string that is non-empty and
 * single-line once trimmed, and no longer than `maxChars` characters.
 * Returns the trimmed value.
 */
function parseProfileText(value: unknown, key: string, maxChars: number): string {
  if (typeof value !== "string") {
    throw new Error(`[profile].${key} must be a string, got ${typeof value}`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`[profile].${key} must not be empty; leave it out instead`);
  }
  if (LINE_BREAK_PATTERN.test(trimmed)) {
    throw new Error(`[profile].${key} must be a single line`);
  }
  const charCount = [...trimmed].length;
  if (charCount > maxChars) {
    throw new Error(`[profile].${key} must be at most ${maxChars} characters, got ${charCount}`);
  }
  return trimmed;
}

/**
 * Parse and validate `[profile]` (M48). Unknown keys are rejected: this
 * section is sent to every principal, so a typo that silently drops a
 * field is worth a startup failure. The avatar file itself is checked
 * later, at daemon startup, by `src/profile/avatar.ts`.
 */
function parseProfileConfig(raw: unknown): TomlProfileConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`[profile] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;

  const unknownKeys = Object.keys(section).filter((key) => !PROFILE_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(
      `[profile] has unknown key(s): ${unknownKeys.join(", ")}. Expected: ${PROFILE_KEYS.join(", ")}`,
    );
  }

  const result: TomlProfileConfig = {};
  if (section.display_name !== undefined) {
    result.display_name = parseProfileText(
      section.display_name,
      "display_name",
      PROFILE_LIMITS.DISPLAY_NAME_MAX_CHARS,
    );
  }
  if (section.tagline !== undefined) {
    result.tagline = parseProfileText(section.tagline, "tagline", PROFILE_LIMITS.TAGLINE_MAX_CHARS);
  }
  if (section.accent_color !== undefined) {
    const color = section.accent_color;
    if (typeof color !== "string" || !ACCENT_COLOR_PATTERN.test(color)) {
      throw new Error(
        `[profile].accent_color must be "#" followed by six hex digits (e.g. "#2E7D32"), got ${JSON.stringify(color)}`,
      );
    }
    result.accent_color = color;
  }
  if (section.avatar !== undefined) {
    const avatar = section.avatar;
    if (typeof avatar !== "string" || avatar.trim().length === 0) {
      throw new Error(`[profile].avatar must be a non-empty path, got ${JSON.stringify(avatar)}`);
    }
    result.avatar = avatar.trim();
  }
  return result;
}

function parseContextTocConfig(raw: unknown): TomlContextTocConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[context_toc] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlContextTocConfig = {};

  if (section.dirs !== undefined) {
    const settingValue = section.dirs;
    if (!Array.isArray(settingValue) || settingValue.some((dir) => typeof dir !== "string")) {
      throw new Error(
        `[context_toc] dirs must be an array of strings, got ${String(settingValue)}`,
      );
    }
    result.dirs = settingValue as string[];
  }

  if (section.max_tokens_per_toc !== undefined) {
    const settingValue = section.max_tokens_per_toc;
    if (typeof settingValue !== "number" || !Number.isInteger(settingValue) || settingValue < 1) {
      throw new Error(
        `[context_toc] max_tokens_per_toc must be a positive integer, got ${String(settingValue)}`,
      );
    }
    result.max_tokens_per_toc = settingValue;
  }

  return result;
}

function parseSecretsConfig(raw: unknown): TomlSecretsConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[secrets] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlSecretsConfig = {};
  if (section.backend !== undefined) {
    if (typeof section.backend !== "string") {
      throw new Error(`[secrets].backend must be a string, got ${typeof section.backend}`);
    }
    result.backend = section.backend;
  }
  if (section.file !== undefined) {
    if (typeof section.file !== "string") {
      throw new Error(`[secrets].file must be a string, got ${typeof section.file}`);
    }
    result.file = section.file;
  }
  if (section.passphrase !== undefined) {
    if (typeof section.passphrase !== "string") {
      throw new Error(`[secrets].passphrase must be a string, got ${typeof section.passphrase}`);
    }
    result.passphrase = section.passphrase;
  }
  return result;
}

function parseHttpConfig(raw: unknown): TomlHttpConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[http] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlHttpConfig = {};
  if (section.enabled !== undefined) {
    if (typeof section.enabled !== "boolean") {
      throw new Error(`[http].enabled must be a boolean, got ${typeof section.enabled}`);
    }
    result.enabled = section.enabled;
  }
  if (section.host !== undefined) {
    if (typeof section.host !== "string") {
      throw new Error(`[http].host must be a string, got ${typeof section.host}`);
    }
    result.host = section.host;
  }
  if (section.port !== undefined) {
    const port = section.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(
        `[http].port must be an integer between 1 and 65535, got ${JSON.stringify(port)}`,
      );
    }
    result.port = port;
  }
  return result;
}

function parseDatabaseConfig(raw: unknown): TomlDatabaseConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[database] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlDatabaseConfig = {};
  if (section.client !== undefined) {
    if (typeof section.client !== "string" || !DB_CLIENTS.includes(section.client as DbClient)) {
      throw new Error(
        `[database].client must be one of ${DB_CLIENTS.join(", ")}, got ${JSON.stringify(section.client)}`,
      );
    }
    result.client = section.client as DbClient;
  }
  if (section.file !== undefined) {
    if (typeof section.file !== "string") {
      throw new Error(`[database].file must be a string, got ${typeof section.file}`);
    }
    result.file = section.file;
  }
  if (section.connection !== undefined) {
    if (typeof section.connection !== "string") {
      throw new Error(`[database].connection must be a string, got ${typeof section.connection}`);
    }
    result.connection = section.connection;
  }
  return result;
}

function parseLogConfig(raw: unknown): TomlLogConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[log] must be a table, got ${typeof raw}`);
  }
  const section = raw as Record<string, unknown>;
  const result: TomlLogConfig = {};
  if (section.level !== undefined) {
    if (typeof section.level !== "string" || !LOG_LEVELS.includes(section.level as LogLevel)) {
      throw new Error(
        `[log].level must be one of ${LOG_LEVELS.join(", ")}, got ${JSON.stringify(section.level)}`,
      );
    }
    result.level = section.level as LogLevel;
  }
  if (section.startup_summary !== undefined) {
    if (typeof section.startup_summary !== "boolean") {
      throw new Error(
        `[log].startup_summary must be a boolean, got ${typeof section.startup_summary}`,
      );
    }
    result.startup_summary = section.startup_summary;
  }
  return result;
}

/**
 * Read a built-in provider's `api_key` from `[providers.<name>] api_key`.
 * Returns undefined when the section or key is absent. Used by the
 * config layer to populate `config.providers.<name>ApiKey` for the
 * built-in `anthropic` and `openrouter` providers — local providers
 * declared via `[providers.<name>]` with their own `api_key` continue
 * to flow through `parseLocalProviderConfigs`.
 */
export function getProviderApiKey(
  rawProviders: TomlProvidersConfig,
  name: string,
): string | undefined {
  const section = rawProviders[name];
  if (section === undefined || section === null || typeof section !== "object") return undefined;
  const apiKey = (section as Record<string, unknown>).api_key;
  if (apiKey === undefined) return undefined;
  if (typeof apiKey !== "string") {
    throw new Error(`[providers.${name}].api_key must be a string, got ${typeof apiKey}`);
  }
  return apiKey;
}

function parseGatewaysConfig(raw: unknown): TomlGatewaysConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[gateways] must be a table, got ${typeof raw}`);
  }

  const result: TomlGatewaysConfig = {};
  const rawMap = raw as Record<string, unknown>;

  // WhatsApp support was removed. Refuse to start rather than ignore the
  // section, so an operator doesn't think the gateway is still running.
  if (rawMap.whatsapp !== undefined) {
    throw new Error(
      "[gateways.whatsapp]: WhatsApp support has been removed from Sycamore. " +
        "Delete the [gateways.whatsapp] section (and [gateways.whatsapp.inter_agent], " +
        "if present) from sycamore.toml.",
    );
  }

  if (rawMap.chat !== undefined) {
    result.chat = parseGatewaysChatConfig(rawMap.chat);
  }

  return result;
}

function parseGatewaysChatConfig(raw: unknown): TomlGatewaysChatConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`[gateways.chat] must be a table, got ${typeof raw}`);
  }

  const rawMap = raw as Record<string, unknown>;
  const result: TomlGatewaysChatConfig = {};

  if (rawMap.inbound_media_paths !== undefined) {
    if (!Array.isArray(rawMap.inbound_media_paths)) {
      throw new Error(
        `[gateways.chat] inbound_media_paths must be an array of strings, got ${typeof rawMap.inbound_media_paths}`,
      );
    }
    for (const entry of rawMap.inbound_media_paths) {
      if (typeof entry !== "string") {
        throw new Error(
          `[gateways.chat] inbound_media_paths entries must be strings, got ${typeof entry}`,
        );
      }
    }
    result.inbound_media_paths = rawMap.inbound_media_paths;
  }

  return result;
}

/**
 * Load and parse `sycamore.toml` from the given path.
 * Returns the empty/default config if the file doesn't exist.
 * Throws on parse errors — a malformed config is a startup failure.
 *
 * Results are memoised per-path for the lifetime of the process.
 * Daemon and CLI invocations are both short-lived relative to how
 * often an operator edits their TOML; caching across multiple calls
 * within one process avoids the "read the file twice on every CLI
 * invocation" noise that bothered operators in v0.29.0. Tests that
 * need fresh loads between cases call `clearTomlConfigCache()` in
 * their teardown.
 */
const tomlCache = new Map<string, SycamoreTomlConfig>();

export function loadTomlConfig(path: string): SycamoreTomlConfig {
  const cached = tomlCache.get(path);
  if (cached !== undefined) return cached;

  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      tomlCache.set(path, EMPTY_TOML_CONFIG);
      return EMPTY_TOML_CONFIG;
    }
    throw err;
  }

  const parsed = parseTomlConfig(raw);
  tomlCache.set(path, parsed);
  return parsed;
}

/**
 * Drop the in-process TOML cache. Tests that want to observe
 * re-parsing between cases call this in their beforeEach/afterEach.
 * Not meant for production code paths — the daemon loads once and
 * the CLI is short-lived.
 */
export function clearTomlConfigCache(): void {
  tomlCache.clear();
}

const PERMISSION_BITS_MASK = 0o777;

/**
 * Verify that the operator's `sycamore.toml` is mode `0600` (or the
 * read-only equivalent `0400`), refusing to proceed otherwise. Carries
 * over the perm-gate semantics that previously lived on `.env` (and
 * its dedicated loader) before the chunk-2 transition.
 *
 * Missing file is a no-op — the daemon tolerates a missing TOML and
 * falls back to defaults. The gate only fires when the file actually
 * exists. Throws a descriptive `Error` on bad perms; the caller
 * (typically `src/config/index.ts`) lets it propagate to abort
 * startup.
 *
 * Deliberately not bundled into `loadTomlConfig` itself — the loader
 * is also exercised by tests against fixture files in `/tmp` (mode
 * 0644 by default) and by template-validation that reads the bundled
 * `templates/sycamore-sample.toml`. Only the operator's live config
 * needs the gate, and the call site in `src/config/index.ts` is the
 * single place that knows it's loading that specific file.
 */
export function assertTomlPermissions(path: string): void {
  let stat;
  try {
    stat = statSync(path);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }

  const perms = stat.mode & PERMISSION_BITS_MASK;
  const allowed: readonly number[] = FILE_PERMISSIONS.ENV_ALLOWED_MODES;
  if (allowed.includes(perms)) return;

  const recommendedMode = FILE_PERMISSIONS.ENV_RECOMMENDED_MODE.toString(8).padStart(3, "0");
  const actual = `0${perms.toString(8).padStart(3, "0")}`;
  throw new Error(
    [
      ``,
      `FATAL: ${path} has unsafe file permissions.`,
      ``,
      `  Path:     ${path}`,
      `  Mode:     ${actual} (group or world readable)`,
      `  Required: 0${recommendedMode}`,
      ``,
      `Sycamore will not start until this is corrected:`,
      ``,
      `  chmod 0${recommendedMode} ${path}`,
      ``,
    ].join("\n"),
  );
}
