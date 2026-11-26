/**
 * Sycamore's central constants file.
 *
 * Any value that is (a) used in more than one place, (b) a magic number/string
 * that wouldn't be self-explanatory at the point of use, or (c) a default that
 * an env var overrides, belongs here. Domain-specific constants that are only
 * used within one subsystem can live alongside their subsystem's code.
 *
 * See CLAUDE.md, "Style > No magic strings or numbers".
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Node environments. We follow the standard Node.js convention of using
 * `NODE_ENV` with values "development" / "production" / "test". Third-party
 * packages (including Knex and Fastify) already understand these values;
 * using them gets us free integration with existing tooling.
 */
export const NODE_ENVIRONMENTS = ["development", "production", "test"] as const;
export type NodeEnvironment = (typeof NODE_ENVIRONMENTS)[number];

export const DB_CLIENTS = ["better-sqlite3", "pg", "mysql2"] as const;
export type DbClient = (typeof DB_CLIENTS)[number];

/**
 * Default values used by the config loader when a setting is not given.
 * These are the *fallbacks*; the authoritative values live in
 * `sycamore.toml` (or, for `NODE_ENV`, the process environment) and are
 * read via the config module.
 */
export const DEFAULTS = {
  /**
   * An unset `NODE_ENV` means production, so forgetting it fails closed.
   * Development mode relaxes things (the chat socket's dev-principal
   * fallback, `dev_only` tools, `syc_dev_` keys), so it has to be asked for:
   * `npm run dev` sets it, and vitest sets `test`.
   */
  NODE_ENV: "production" satisfies NodeEnvironment,
  /** The HTTP listener is off unless `[http] enabled = true`. */
  HTTP_ENABLED: false,
  HTTP_HOST: "127.0.0.1",
  HTTP_PORT: 3000,
  DB_CLIENT: "better-sqlite3" satisfies DbClient,
  DB_FILE_PATH: "~/.sycamore/data/sycamore.sqlite",
  LOG_LEVEL: "info" satisfies LogLevel,
  /** Hourly re-probe of remote MCP servers' availability (seconds). */
  MCP_HEALTH_CHECK_INTERVAL_SECONDS: 3600,
  /** Per-request timeout for MCP discovery + tool calls (seconds). */
  MCP_REQUEST_TIMEOUT_SECONDS: 30,
} as const;

/** Defaults for the activity-signals subsystem (M39). */
export const ACTIVITY_DEFAULTS = {
  /** Kill an activity hook command if it runs longer than this (ms). */
  HOOK_TIMEOUT_MS: 5000,
  /** Default MQTT topic prefix when none is configured. */
  MQTT_TOPIC_PREFIX: "sycamore",
  /** Default MQTT QoS for activity publishes. */
  MQTT_QOS: 0,
} as const;

/**
 * Default memory strategy. The operator can override via MEMORY_STRATEGY
 * in .env. Unknown names are a startup failure.
 */
export const DEFAULT_MEMORY_STRATEGY = "standard-2026-04";

/**
 * File permission modes used by the startup security checks.
 */
export const FILE_PERMISSIONS = {
  /** Acceptable modes for `.env` (both read-only and owner-writable). */
  ENV_ALLOWED_MODES: [0o600, 0o400] as const,
  /** The recommended mode for `.env`. Suggested in error messages. */
  ENV_RECOMMENDED_MODE: 0o600,
  /** Mode for the Sycamore data directory (~/.sycamore/data). */
  DATA_DIR_MODE: 0o700,
  /** Bitmask matching any execute bit (owner/group/other) — "is this runnable?". */
  EXECUTABLE_MASK: 0o111,
} as const;

/**
 * Chat socket conventions. The production socket lives under
 * `/var/sycamore/<agent_user>.sock`, owned `agent:sycamore` with mode
 * `0660`. The directory itself is `3775 root:sycamore` so newly-bound
 * sockets inherit the `sycamore` group automatically and only a socket's
 * owner can remove it. See docs/installation.md.
 */
/**
 * The principal a development database seeds so the daemon has an identity
 * before the operator creates one. Once a real principal exists, it's
 * preferred (`resolveOperatorPrincipal`), and `sycamore doctor` does the same.
 */
export const DEV_PRINCIPAL = {
  ID: "00000000-0000-0000-0000-000000000001",
  DISPLAY_NAME: "Developer",
} as const;

export const CHAT_SOCKET = {
  /** Production socket directory (one socket per agent user). */
  DIR_PROD: "/var/sycamore",
  /** POSIX group whose members can connect to any agent's chat socket. */
  GROUP_NAME: "sycamore",
  /**
   * The sticky bit the production directory (`3775 root:sycamore`) must
   * carry: only a socket's owner can then remove or rename it, so one
   * agent can't take another's path.
   */
  STICKY_BIT: 0o1000,
  /** How long to wait when probing an existing socket for a live daemon. */
  LIVE_PROBE_TIMEOUT_MS: 1000,
} as const;

/**
 * Memory system defaults. Overridable via [memory] in sycamore.toml.
 * See docs/memory.md.
 */
export const MEMORY_DEFAULTS = {
  /** Short-term entries older than this are candidates for dream promotion. */
  SHORT_TERM_MAX_AGE_HOURS: 48,
  /** Dream triggers if short-term exceeds this size. */
  SHORT_TERM_MAX_SIZE_KB: 64,
  /** Long-term FIFO ejects oldest entries when this size is exceeded. */
  LONG_TERM_MAX_SIZE_KB: 128,
  /** Emergency dream threshold — short-term is dangerously full. */
  EMERGENCY_DREAM_THRESHOLD_KB: 96,
  /**
   * Long-term rollup (M42.3): keep roughly this many raw daily files. A rollup
   * run fires only when the daily count exceeds this, so it can run daily and
   * mostly skip. Tier-shape knob — `[memory.long_term]`.
   */
  LONG_TERM_MAX_DAILY_FILES: 14,
  /**
   * How many of the oldest dailies a rollup run decants. Small by design — the
   * corpus drains over several daily runs rather than one big timeout-prone pass.
   */
  LONG_TERM_DECANT_BATCH_SIZE: 4,
  /** A `misc.md` subsection past this many bullets graduates to its own topic file. */
  LONG_TERM_MISC_PROMOTE_BULLETS: 10,
  /**
   * Memory catalog (M49): pinned topics are loaded in full, most-read first, up
   * to this many estimated tokens. Past it, a pinned topic falls back to its
   * index line (with a warning). About five topics at the size cap below.
   */
  LONG_TERM_PIN_BUDGET_TOKENS: 16_384,
  /** Dailies from the last this-many days are loaded in full; older ones are index entries. */
  LONG_TERM_RECENT_DAILIES_DAYS: 3,
  /** A topic merge that would grow a topic past this many estimated tokens splits it instead. */
  LONG_TERM_TOPIC_MAX_TOKENS: 3_072,
} as const;

/**
 * Memory change events (M56). Not operator-tunable: these bound the change
 * sweep the dream runs, and are first guesses to revisit against real runs.
 */
export const MEMORY_CHANGES_DEFAULTS = {
  /** Sweep attempts before a failing event is given up on (`failed`). */
  MAX_ATTEMPTS: 3,
  /** An event matching more files than this has terms too broad to trust (`skipped`). */
  MAX_FILES_PER_EVENT: 30,
  /** Search terms shorter than this are ignored: they match too much. */
  MIN_TERM_LENGTH: 3,
  /** Most search terms kept per event. */
  MAX_TERMS: 8,
  /** Changes applied in the last this-many days are shown to the dream. */
  RECENT_DAYS: 30,
  /** An edit list touching more than this share of a file's non-blank lines is refused. */
  MAX_EDIT_SHARE: 0.5,
  /**
   * Output budget for one fix call. The edit list itself is short, but a
   * reasoning model (Gemini Flash, say) spends its thinking from the same
   * budget, and `minimal` thinking can only turn that off for Claude models.
   * 4,096 cut off a third of the files on Coop's Gemini alias.
   */
  FIX_MAX_TOKENS: 16_384,
  /** Fix calls in flight at once. Each file is independent; this just shortens a big backfill. */
  FIX_CONCURRENCY: 4,
  /** Output budget for one `scan` detection call, with room for reasoning as above. */
  SCAN_MAX_TOKENS: 8192,
} as const;

/**
 * Vault defaults (M41). Version-pruning policy for `~/.sycamore/vault/`.
 * Overridable via `[vault]` in sycamore.toml. The policy is age + min-keep:
 * delete versions older than `RETENTION_DAYS`, but always keep at least
 * `MIN_KEEP` of the most recent versions per file regardless of age.
 */
export const VAULT_DEFAULTS = {
  /** Delete versions older than this many days … */
  RETENTION_DAYS: 90,
  /** … but always keep at least this many of the most recent per file. */
  MIN_KEEP: 10,
} as const;

/**
 * Inner monologue defaults (M50). Overridable via `[monologue]` in
 * sycamore.toml. The note caps are first guesses; the housekeeping summary
 * logs how often each one is hit so they can be tuned from real data.
 */
export const MONOLOGUE_DEFAULTS = {
  /**
   * On by default: `note_to_self` has earned its place on every agent. The
   * notes are read by a monologue program; `sycamore init` lists creating one
   * as a setup step, and `sycamore doctor` warns when there isn't one.
   */
  ENABLED: true,
  /** Largest note, in estimated tokens. A note is a line or two, not a report. */
  NOTE_MAX_TOKENS: 80,
  /** Most notes one conversation may write in a rolling 24 hours. */
  NOTES_PER_CONVERSATION_PER_DAY: 5,
  /** Most unread notes waiting for the monologue before new ones are refused. */
  MAX_PENDING_NOTES: 50,
} as const;

/**
 * Time awareness in conversations (M53). Overridable via `[chat]` in
 * sycamore.toml.
 */
export const MESSAGE_TIME_DEFAULTS = {
  /**
   * A message's `<sent>` tag carries `since_previous` only when the gap since
   * the previous turn is at least this many minutes. Shorter gaps are normal
   * back-and-forth and not worth the tokens.
   */
  SINCE_PREVIOUS_MINUTES: 60,
} as const;

/**
 * Daydream defaults (M50.1). Overridable via `[daydream]` in sycamore.toml.
 * The numbers besides the window are first guesses until we see real data.
 * `MAX_PER_DAY` is the real money guard: the worst case is that many program
 * runs a day, however many programs use the daydream schedule.
 */
export const DAYDREAM_DEFAULTS = {
  /** On by default, so a reflections program can read the agent's notes. Capped by `max_per_day`. */
  ENABLED: true,
  /** Minutes with no human conversation before a daydream can fire. */
  IDLE_MINUTES: 20,
  /** Minimum minutes between daydream attempts. */
  MIN_GAP_MINUTES: 60,
  /** Most daydreams in one agent-local day. */
  MAX_PER_DAY: 8,
  /** Agent-local time window daydreams may fire in (end exclusive). */
  WINDOW: "09:00-21:00",
  /**
   * Treat a held memory lock (dream / housekeeping) older than this as stale
   * for the daydream's "is the memory lock held?" gate. Matches the
   * housekeeping runners' stale-lock ceiling.
   */
  MEMORY_LOCK_STALE_MS: 30 * 60 * 1000,
} as const;

/**
 * Bio-housekeeping defaults (M42). The "bio tidy" pass that collapses an
 * accreted contact bio into a single de-duplicated biography. Overridable via
 * `[housekeeping]` in sycamore.toml. Default-off: Phase 1 is opt-in while it is
 * validated against real bios.
 */
export const HOUSEKEEPING_DEFAULTS = {
  /** Master switch. Off by default — the operator opts in. */
  ENABLED: false,
  /**
   * Model alias for the tidy LLM call. `fast` (the built-in Haiku alias) tidied
   * real bios cleanly in validation; operators can point `[housekeeping].model`
   * at a more capable alias (e.g. the built-in `code` → Sonnet) if they prefer.
   */
  MODEL_ALIAS: "fast",
  /** Low temperature — this is reconciliation, not creativity. */
  TEMPERATURE: 0.2,
  /** Output budget for the rewritten bio (also used for core). */
  MAX_TOKENS: 8192,
  /** Eligibility: a bio needs at least this many `## Dream updates` sections to be tidied. */
  MIN_DREAM_SECTIONS: 3,
  /**
   * Which housekeeping domains run. `core` and `long_term` are opt-in (add them
   * to this list). The long-term rollup (`long_term`) is M42.3 — topic-decant.
   */
  TARGETS: ["bios"] as readonly string[],
  /**
   * Long-term rollup (M42.3) output budget for one decant batch (the LLM call's
   * max_tokens). Higher than the single-file tidies — a batch rewrites several
   * topic files in one response.
   */
  ROLLUP_MAX_TOKENS: 16384,
  /**
   * Deterministic DB-prune sweeps (M46.2), opt-in via the `conversations` /
   * `programs` targets. Both are age-gated in days.
   *
   * Ephemeral conversations (a program / silent-cron per-iteration thread) are
   * pure debris, so a fortnight is generous. Terminal programs (completed
   * one-shot reminders, cancelled/failed runs) keep a month of history before
   * they're reaped.
   */
  EPHEMERAL_CONVERSATION_RETENTION_DAYS: 14,
  TERMINAL_PROGRAM_RETENTION_DAYS: 30,
  /**
   * `conversations` sweep (M50): inner monologues the dream has finalised are
   * reaped after this many days. Their content is already in memory; a month
   * leaves time to read one back.
   */
  MONOLOGUE_RETENTION_DAYS: 30,
  /**
   * `shell_output` sweep: buffered `shell_exec` output files older than this are
   * reaped. Hours (not days) — the buffer dir is pure scratch, so an aggressive
   * cap aligned with the nightly housekeeping cadence keeps it near-empty.
   */
  SHELL_OUTPUT_RETENTION_HOURS: 24,
  /**
   * `self_notes` sweep (M50): consumed self notes are deleted after this many
   * days, matching the ephemeral-conversation window. Unread notes older than
   * `SELF_NOTES_STALE_HOURS` are reported, since the monologue should have
   * read them by then.
   */
  SELF_NOTES_RETENTION_DAYS: 14,
  SELF_NOTES_STALE_HOURS: 48,
  /**
   * `tempfiles` sweep: editor backups (`file~`, `#file#`) older than this are
   * deleted. A day leaves a backup alone while its edit might still need it.
   */
  TEMPFILES_RETENTION_HOURS: 24,
} as const;

/**
 * `shell_exec` bounded-output defaults (M47). Streams above `MAX_INLINE_TOKENS`
 * are buffered to a file with only a head/tail slice returned inline. Tunable
 * under `[tools.shell_exec]`.
 */
/**
 * Request/response captures (debugging dumps written when `[capture]` is on,
 * or per chat connection with `/capture on`). They live under the data dir
 * and the `captures` housekeeping target prunes them.
 */
export const CAPTURE_DEFAULTS = {
  /** Subdirectory under the resolved data dir. */
  SUBDIR: "captures",
  /**
   * Keep captures this long. A week covers "what happened last Tuesday"; Zee
   * accumulated 623 MB in five months when nothing pruned them.
   */
  RETENTION_HOURS: 168,
  /** Where captures were written before 0.53: relative to the daemon's working directory. */
  LEGACY_RELATIVE_DIR: "var/captures",
} as const;

export const SHELL_OUTPUT_DEFAULTS = {
  /** Estimated-token size at or under which a stream is returned inline verbatim. */
  MAX_INLINE_TOKENS: 2000,
  /** Leading lines kept inline when a text stream is buffered. */
  HEAD_LINES: 50,
  /** Trailing lines kept inline when a text stream is buffered. */
  TAIL_LINES: 30,
  /** Buffer subdirectory under the resolved data dir. */
  SUBDIR: "shell-output",
} as const;

/**
 * Backup (M52). The mirror + snapshot layout under `[backup].dir`, which has no
 * default: backups are off until the operator (or the template, on a new
 * install) sets it.
 */
export const BACKUP_DEFAULTS = {
  /** Snapshots older than this many days are pruned after each snapshot. */
  SNAPSHOT_MAX_DAYS: 60,
  /**
   * Reconstructible junk never copied into the mirror. `.git` is deliberately
   * not here: that history is worth keeping. `[backup].excludes` replaces this
   * list rather than extending it.
   */
  EXCLUDES: [
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    "*.pyc",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
  ] as readonly string[],
  /** Live copy of the backed-up directories, laid out by `$HOME`-relative path. */
  MIRROR_SUBDIR: "mirror",
  /** Timestamped tgz archives of the mirror. */
  SNAPSHOTS_SUBDIR: "snapshots",
  /** Pre-restore copies made by the agent's `backup_restore` tool. */
  RESTORES_SUBDIR: "restores",
  /** Serialises backup runs (CLI, housekeeping and the agent's tool). */
  LOCK_FILENAME: ".backup.lock",
  /**
   * A backup lock older than this is taken to be left behind by a crashed run
   * and is reclaimed. Far longer than any real run, including a first mirror.
   */
  LOCK_STALE_MS: 6 * 60 * 60 * 1000,
  /**
   * The Sycamore root is mirrored under the dream/housekeeping lock, so a
   * backup never catches a memory file mid-rewrite. Wait out a long dream, and
   * reclaim a lock held implausibly long, exactly as the housekeeping runners do.
   */
  MEMORY_LOCK_WAIT_MS: 30 * 60 * 1000,
  MEMORY_LOCK_STALE_MS: 30 * 60 * 1000,
  /** When the last mirror finished, for `sycamore backup status`. */
  LAST_MIRROR_FILENAME: ".last-mirror.json",
  /** The backups dir holds the TOML and the secrets store, so owner-only. */
  DIR_MODE: 0o700,
  /** Snapshots and the backup's own state files. */
  FILE_MODE: 0o600,
  /**
   * The agent's `backup_create` refuses a second full backup within this long
   * of the newest snapshot, unless told the person asked again. Stops a loop
   * (a misbehaving program, say) filling the disk with tarballs.
   */
  AGENT_FULL_BACKUP_MIN_GAP_MS: 60 * 60 * 1000,
  /** Suffix on snapshots the agent made, so an operator can tell them apart. */
  AGENT_SNAPSHOT_SUFFIX: "-agent",
  /** The external tool the mirror is built with; required when backups are on. */
  RSYNC_BINARY: "rsync",
  /** The housekeeping target name. */
  HOUSEKEEPING_TARGET: "backup",
  /**
   * The dream/housekeeping lockfile in the data dir. The mirror takes it
   * around the Sycamore directory (app.ts and the housekeeping CLI name the
   * same file).
   */
  MEMORY_LOCK_FILENAME: "dream.lock",
} as const;

/**
 * Inbound files from sycamore-web (M55): the socket `upload` message, the
 * ClamAV scan, and the save into `~/Downloads/`. `[uploads] enabled` is the
 * switch.
 */
export const UPLOAD_SCANNERS = ["clamdscan", "clamscan", "off"] as const;
export type UploadScanner = (typeof UPLOAD_SCANNERS)[number];

export const UPLOADS_DEFAULTS = {
  /** Off until the operator turns it on, so hosts without ClamAV start as before. */
  ENABLED: false,
  /** 10 MiB, like an email attachment. Raise to 20 MiB later if it's tight. */
  MAX_BYTES: 10 * 1024 * 1024,
  /** Spreadsheets, documents, text and images. Lower case, no dot. */
  EXTENSIONS: [
    "xlsx",
    "xls",
    "ods",
    "csv",
    "tsv",
    "pdf",
    "docx",
    "odt",
    "txt",
    "md",
    "json",
    "png",
    "jpg",
    "jpeg",
    "webp",
    "gif",
  ],
  SCAN: "clamdscan" as UploadScanner,
  /** How long a waiting file keeps getting a note on the person's messages. */
  REMINDER_HOURS: 24,
  /** The most notes a waiting file gets, whatever the time. */
  REMINDER_MAX_MESSAGES: 5,
} as const;

/**
 * Fixed values for the upload pipeline (M55) that aren't operator settings.
 */
export const UPLOAD_LIMITS = {
  /** Under the data directory: `<data>/uploads/`. Never in the agent's view. */
  SUBDIR: "uploads",
  /** Files wait here while they're scanned. Emptied on startup. */
  STAGING_SUBDIR: "staging",
  /** Infected files are kept here, mode 0600, then pruned. */
  QUARANTINE_SUBDIR: "quarantine",
  QUARANTINE_RETENTION_DAYS: 30,
  /**
   * Saved names are trimmed to this many UTF-8 bytes, extension kept. Linux
   * allows 255 bytes; this leaves room for " (1000)" and the quarantine
   * prefix (a UUID and a dash).
   */
  FILENAME_MAX_BYTES: 200,
  /** The largest `[uploads] max_bytes` accepted: the socket buffers a whole upload line. */
  MAX_BYTES_CEILING: 64 * 1024 * 1024,
  /** A scan that runs longer than this is killed and the upload refused. */
  SCAN_TIMEOUT_MS: 120_000,
  /** The startup check that the scanner is there and answering. */
  SCANNER_CHECK_TIMEOUT_MS: 15_000,
  /** Mode for saved and quarantined files. */
  FILE_MODE: 0o600,
  /** Mode for the staging and quarantine directories. */
  DIR_MODE: 0o700,
} as const;

/**
 * Limits on a `POST /events` body. Every field ends up in the event's turn,
 * so the limits are in estimated tokens (the project's one unit for
 * LLM-bound size): enough for a label and a page of structured detail, not
 * enough for a caller to fill the context window.
 */
export const EVENT_LIMITS = {
  /** `kind`, the event's label ("cpu.alert", "deploy.finished"). */
  KIND_MAX_TOKENS: 50,
  /** `source`, who sent it ("web5", "grafana"). */
  SOURCE_MAX_TOKENS: 50,
  /** `metadata`, measured as the JSON the turn shows. */
  METADATA_MAX_TOKENS: 2000,
} as const;

/**
 * Outbound files in chat (M59): the agent attaches a file to its reply with
 * `chat_attach`, and the client fetches it on demand. `[attachments] enabled`
 * is the switch.
 */
/** `[forms]`: input forms the agent opens in chat. */
export const FORMS_DEFAULTS = {
  /** On: the tool is offered only to clients that said they can show forms. */
  ENABLED: true,
  /** How long a form waits for an answer. */
  EXPIRY_MINUTES: 60,
  /** The longest an operator can make a form wait: a week. */
  EXPIRY_MINUTES_CEILING: 7 * 24 * 60,
} as const;

export const ATTACHMENTS_DEFAULTS = {
  /** Off until the operator turns it on. */
  ENABLED: false,
  /** 10 MiB, the same as uploads, but a separate setting. */
  MAX_BYTES: 10 * 1024 * 1024,
  /** Copies are deleted this many days after they're attached. */
  RETENTION_DAYS: 7,
  /** A backstop against a looping agent filling the disk. */
  MAX_PER_CONVERSATION: 50,
  /** Images, spreadsheets, text and a few others. Every one is in `ATTACHMENT_MIME_TYPES`. */
  EXTENSIONS: [
    "png",
    "jpg",
    "jpeg",
    "webp",
    "gif",
    "xlsx",
    "ods",
    "csv",
    "md",
    "txt",
    "json",
    "pdf",
    "zip",
  ],
} as const;

/**
 * Fixed values for attachments (M59) that aren't operator settings.
 */
export const ATTACHMENT_LIMITS = {
  /** Under the data directory: `<data>/attachments/<conversation-id>/`. Never in the agent's view. */
  SUBDIR: "attachments",
  /** The largest `[attachments] max_bytes` accepted: a fetch sends the whole file in one line. */
  MAX_BYTES_CEILING: 64 * 1024 * 1024,
  /** Stored names are trimmed to this many UTF-8 bytes, extension kept, as for uploads. */
  FILENAME_MAX_BYTES: 200,
  /** Mode for the copies. */
  FILE_MODE: 0o600,
  /** Mode for the store and its conversation folders. */
  DIR_MODE: 0o700,
  /** The daemon prunes expired copies at startup and this often after. */
  PRUNE_INTERVAL_MS: 24 * 60 * 60 * 1000,
  /** Doctor allows this long past `retention_days` before calling a copy stale. */
  DOCTOR_GRACE_DAYS: 1,
  /** Attachment ids are this prefix plus a UUID. */
  ID_PREFIX: "att_",
} as const;

/**
 * Components from the hub (M54): installing, updating and publishing helpers
 * through sycamore-hub's registry. `[hub] url` is the switch.
 */
export const COMPONENTS_DEFAULTS = {
  /** The secret holding the agent's hub token: the one the `socials` helper uses. */
  TOKEN_SECRET: "socials_token",
  /** Releases kept in the local cache per component, for rollback. */
  CACHE_KEEP: 3,
  /** The hub's API prefix, after `[hub] url`. */
  API_PREFIX: "/v1",
  /** Seconds before a hub request is abandoned. */
  REQUEST_TIMEOUT_SECONDS: 30,
  /** The only component type with an installer so far. */
  HELPER_TYPE: "helper",
  /** The manifest inside every helper, part of the content hash. */
  MANIFEST_FILENAME: "component.json",
  /** The install marker inside every installed component; never part of the hash. */
  MARKER_FILENAME: ".sycamore-component.json",
  /** Under the data directory: the release cache, replaced folders and the lock. */
  DATA_SUBDIR: "components",
  CACHE_SUBDIR: "cache",
  REPLACED_SUBDIR: "replaced",
  LOCK_FILENAME: "components.lock",
  /** The first version `publish --init` writes. */
  INITIAL_VERSION: "1.0.0",
  /** The housekeeping target that installs updates overnight. */
  HOUSEKEEPING_TARGET: "components",
  /** Unpacking bounds, matching the hub's (`GET /v1/limits`). */
  MAX_UNPACKED_BYTES: 20 * 1024 * 1024,
  MAX_FILES: 500,
} as const;

/** Milliseconds in a day — for age-based retention windows. */
export const MILLIS_PER_DAY = 24 * 60 * 60 * 1000;

/** Milliseconds in an hour — for short (sub-day) age-based retention windows. */
export const MILLIS_PER_HOUR = 60 * 60 * 1000;

/** Milliseconds in a second. */
export const MILLIS_PER_SECOND = 1000;

/**
 * End-to-end deadlines for provider HTTP calls made with plain `fetch`
 * (local and OpenRouter, and the model lists). `AbortSignal.timeout`
 * covers the body as well as the headers, so a server that stalls mid-reply
 * fails the call instead of holding it open. The Anthropic SDK has its own
 * timeout (also ten minutes) for messages.
 */
export const PROVIDER_TIMEOUTS = {
  /** A model reply: long enough for a big generation with thinking. */
  REQUEST_MS: 10 * 60 * 1000,
  /** Listing a provider's models. */
  MODEL_LIST_MS: 30 * 1000,
} as const;

/** Permission bits (owner/group/other) — mask for extracting a file's mode. */
export const PERMISSION_BITS_MASK = 0o777;

/** Group + world permission bits — non-zero means a path is not owner-private. */
export const GROUP_WORLD_BITS = 0o077;

/**
 * TOC context-block injection defaults (M45). For each operator-configured
 * directory that contains a `TOC.md`, Sycamore injects that file as a
 * cache-friendly system block so the agent is aware of the corpus and can
 * `file_read` into it on demand. Configured under `[context_toc]`. Off by
 * default — the feature is active only when `dirs` is non-empty.
 */
export const CONTEXT_TOC_DEFAULTS = {
  /** Filename looked for in each configured directory. */
  FILENAME: "TOC.md",
  /**
   * Per-directory estimated-token budget for an injected TOC block (envelope +
   * body). Bodies over the cap are truncated with a logged, visible marker —
   * never silently. Generous enough for a real index, bounded so several
   * monitored dirs can't blow the context.
   */
  MAX_TOKENS_PER_TOC: 2000,
} as const;

/**
 * Core memory maintenance (M49 phase 3).
 */
export const CORE_DEFAULTS = {
  /**
   * `core.md` is loaded into every request; past this many estimated tokens,
   * housekeeping moves the least generally useful sections down to long-term
   * memory. `[memory.core].max_tokens`.
   */
  BUDGET_TOKENS: 6_000,
  /** How many `## Unfiled` bullets one run routes (bounds the routing reply). */
  UNFILED_BATCH_SIZE: 40,
  /** A section bigger than this is offered for demotion in parts. */
  DEMOTE_BLOCK_MAX_TOKENS: 1_200,
} as const;

/**
 * Catalog defaults (M49).
 */
export const CATALOG_DEFAULTS = {
  /** `sycamore catalog stats` looks at reads from the last this-many days. */
  STATS_WINDOW_DAYS: 30,
  /**
   * An unpinned topic opened in at least this many distinct conversations in
   * the window is suggested for pinning. Counting conversations rather than
   * reads stops one long thread that reopens a topic from dominating.
   */
  PIN_SUGGEST_MIN_CONVERSATIONS: 3,
} as const;

/**
 * Agent profile limits (M48). The `[profile]` section is presentation
 * data sent to every principal in the chat-socket `welcome`, so each
 * field is bounded and anything outside these limits refuses startup.
 */
export const PROFILE_LIMITS = {
  /** Longest `display_name`, in characters. */
  DISPLAY_NAME_MAX_CHARS: 64,
  /** Longest `tagline`, in characters. Clients show it as a tooltip or subtitle. */
  TAGLINE_MAX_CHARS: 120,
  /** Largest avatar file. Base64 over the socket makes this roughly a 340 KB line. */
  AVATAR_MAX_BYTES: 256 * 1024,
  /** Smallest avatar edge, in pixels. The avatar must be square. */
  AVATAR_MIN_EDGE_PX: 64,
  /** Largest avatar edge, in pixels. 256 is the recommended size. */
  AVATAR_MAX_EDGE_PX: 1024,
} as const;

/**
 * Project identity. Used in API responses, log banners, and the landing
 * route. Read from `package.json` at module load so a version bump is a
 * one-file edit — no hand-sync between `package.json` and a hard-coded
 * constant. Both `src/constants.ts` (dev) and `dist/constants.js` (prod)
 * sit one directory below the repo root, so `../package.json` resolves
 * identically in both layouts.
 *
 * The npm scope (e.g. `@headwall/`) is stripped from `NAME` — the
 * npm coordinate is a distribution detail; the product name is just
 * "sycamore" everywhere a human or HTTP client sees it.
 */
const PACKAGE_JSON_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf-8")) as {
  name: string;
  version: string;
  engines?: { node?: string };
};

function stripNpmScope(name: string): string {
  const slash = name.indexOf("/");
  return name.startsWith("@") && slash > 0 ? name.slice(slash + 1) : name;
}

export const PROJECT = {
  NAME: stripNpmScope(pkg.name),
  VERSION: pkg.version,
  /** The Node versions package.json's `engines` allows, e.g. ">=22.12.0". */
  NODE_ENGINE: pkg.engines?.node ?? "",
} as const;
