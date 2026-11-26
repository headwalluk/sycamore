/**
 * The settings registry (M57): every setting `sycamore.toml` accepts, with
 * its type, default, the version that added it and a one-line summary.
 *
 * It's a list *about* the settings, not how they're parsed: the parsers in
 * `toml.ts` (and the tool config modules) stay the authority on validation.
 * `sycamore doctor` uses it to spot unknown and retired settings and to say
 * what's new. `tests/config-registry.test.ts` keeps it in step with
 * `templates/sycamore-sample.toml`: a setting in one must be in the other.
 *
 * Adding a setting: add it to the parser, here, and to the sample template,
 * in one commit.
 *
 * Section names with operator-chosen parts use placeholders: `<name>` for a
 * named table (`aliases.<name>`), `[]` for an array of tables
 * (`mcp.servers[]`). `since` is the first release that shipped the setting;
 * settings older than the sample template (0.28.0) carry their best-known
 * version.
 */

export const SETTING_TYPE = {
  string: "string",
  path: "path",
  integer: "integer",
  number: "number",
  boolean: "boolean",
  stringList: "list of strings",
  tableList: "list of tables",
} as const;
export type SettingType = (typeof SETTING_TYPE)[keyof typeof SETTING_TYPE];

/**
 * - `current`: works as documented.
 * - `deprecated`: still works, but has a replacement (see `note`).
 * - `unused`: accepted, but nothing reads it, so it has no effect.
 * - `retired`: removed. It's ignored, or the daemon refuses to start.
 */
export const SETTING_STATUS = {
  current: "current",
  deprecated: "deprecated",
  unused: "unused",
  retired: "retired",
} as const;
export type SettingStatus = (typeof SETTING_STATUS)[keyof typeof SETTING_STATUS];

export interface SettingDefinition {
  section: string;
  key: string;
  type: SettingType;
  /** First release that shipped it. */
  since: string;
  summary: string;
  /** The default in words, when there is one. */
  default?: string;
  /** One most agents should make a decision about, rather than leave on its default. */
  decide?: boolean;
  status: SettingStatus;
  /** For deprecated, unused and retired settings: what to do instead. */
  note?: string;
}

/** A whole section that was removed. */
export interface RetiredSection {
  section: string;
  retired: string;
  note: string;
}

type Extra = Partial<Pick<SettingDefinition, "default" | "decide" | "status" | "note">>;

function setting(
  section: string,
  key: string,
  type: SettingType,
  since: string,
  summary: string,
  extra: Extra = {},
): SettingDefinition {
  return { section, key, type, since, summary, status: SETTING_STATUS.current, ...extra };
}

const { string, path, integer, number, boolean, stringList, tableList } = SETTING_TYPE;
const UNUSED = SETTING_STATUS.unused;

export const SETTINGS: readonly SettingDefinition[] = [
  // ── [agent] and [profile] ──────────────────────────────────────
  setting(
    "agent",
    "locale",
    string,
    "0.28.0",
    "The agent's language and region, as a BCP-47 tag (en-GB).",
    {
      default: "the host's LANG",
    },
  ),
  setting("profile", "display_name", string, "0.51.0", "The name chat clients show for the agent."),
  setting("profile", "tagline", string, "0.51.0", "A one-line description chat clients show."),
  setting("profile", "accent_color", string, "0.51.0", "A colour for chat clients, as #RRGGBB."),
  setting(
    "profile",
    "avatar",
    path,
    "0.51.0",
    "A square PNG, JPEG or WebP image for chat clients.",
  ),

  // ── [aliases] ──────────────────────────────────────────────────
  setting(
    "aliases",
    "<name>",
    string,
    "0.28.0",
    'An alias as "provider/model", or the name of another alias.',
    {
      default: "built-in aliases, used only when [aliases] is empty",
    },
  ),
  setting(
    "aliases.<name>",
    "model",
    string,
    "0.28.0",
    'The model, as "provider/model". Required in an alias table.',
  ),
  setting(
    "aliases.<name>",
    "temperature",
    number,
    "0.28.0",
    "Sampling temperature for this alias.",
  ),
  setting("aliases.<name>", "top_p", number, "0.5.0", "Nucleus sampling for this alias."),
  setting(
    "aliases.<name>",
    "max_tokens",
    integer,
    "0.28.0",
    "Output budget per request for this alias.",
  ),
  setting(
    "aliases.<name>",
    "stop_sequences",
    stringList,
    "0.5.0",
    "Strings that end a reply early.",
  ),

  // ── [tools] ────────────────────────────────────────────────────
  setting("tools", "enabled", stringList, "0.28.0", "The built-in tools the agent may use.", {
    default: "none",
    decide: true,
  }),
  setting("tools.defaults", "timeout_seconds", number, "0.5.0", "Never read.", {
    status: UNUSED,
    note: "delete it",
  }),
  setting("tools.web_fetch", "backend", string, "0.28.0", "How web_fetch reads pages.", {
    default: "native-readability",
  }),
  setting(
    "tools.web_fetch",
    "max_response_bytes",
    integer,
    "0.28.0",
    "Largest page web_fetch will read.",
    {
      default: "5 MiB",
    },
  ),
  setting("tools.web_fetch", "max_redirects", integer, "0.28.0", "Redirects web_fetch follows.", {
    default: "5",
  }),
  setting(
    "tools.web_fetch",
    "timeout_seconds",
    integer,
    "0.28.0",
    "web_fetch's time limit per page.",
    {
      default: "30",
    },
  ),
  setting("tools.web_fetch", "user_agent", string, "0.28.0", "The User-Agent web_fetch sends."),
  setting(
    "tools.web_fetch",
    "respect_robots_txt",
    boolean,
    "0.28.0",
    "Whether web_fetch obeys robots.txt.",
    {
      default: "true",
    },
  ),
  setting(
    "tools.web_fetch",
    "allow_internal",
    boolean,
    "0.28.0",
    "Whether web_fetch may reach private addresses.",
    {
      default: "false",
    },
  ),
  setting(
    "tools.shell_exec",
    "output_max_inline_tokens",
    integer,
    "0.48.0",
    "Output larger than this is saved to a file and trimmed.",
    {
      default: "2000",
    },
  ),
  setting(
    "tools.shell_exec",
    "output_head_lines",
    integer,
    "0.48.0",
    "Lines kept from the start of trimmed output.",
    {
      default: "50",
    },
  ),
  setting(
    "tools.shell_exec",
    "output_tail_lines",
    integer,
    "0.48.0",
    "Lines kept from the end of trimmed output.",
    {
      default: "30",
    },
  ),
  setting(
    "tools.web_search",
    "backend",
    string,
    "0.28.0",
    "brave or searxng. Required if the section is present.",
  ),
  setting(
    "tools.web_search",
    "default_max_results",
    integer,
    "0.28.0",
    "Results per search unless asked for more.",
    {
      default: "10",
    },
  ),
  setting(
    "tools.web_search",
    "hard_max_results",
    integer,
    "0.28.0",
    "The most results a search can ask for.",
    {
      default: "25",
    },
  ),
  setting("tools.web_search", "timeout_seconds", integer, "0.28.0", "Time limit per search.", {
    default: "15",
  }),
  setting(
    "tools.web_search",
    "min_interval_ms",
    integer,
    "0.44.0",
    "Least time between two searches.",
    {
      default: "0",
    },
  ),
  setting(
    "tools.web_search",
    "rate_limit_retries",
    integer,
    "0.44.0",
    "Retries after a rate-limit reply.",
    {
      default: "1",
    },
  ),
  setting(
    "tools.web_search",
    "rate_limit_backoff_ms",
    integer,
    "0.44.0",
    "Wait before a rate-limit retry.",
    {
      default: "1000",
    },
  ),
  setting("tools.web_search.brave", "endpoint", string, "0.31.0", "Brave's search API address."),
  setting(
    "tools.web_search.brave",
    "api_key",
    string,
    "0.31.0",
    "Brave API key. Required for the brave backend.",
  ),
  setting(
    "tools.web_search.searxng",
    "endpoint",
    string,
    "0.31.0",
    "Your SearXNG instance. Required for the searxng backend.",
  ),

  // ── [directories] ──────────────────────────────────────────────
  setting(
    "directories",
    "sycamore",
    path,
    "0.5.0",
    "The agent's own state. sycamore.toml itself always stays in ~/.sycamore.",
    {
      default: "~/.sycamore",
    },
  ),
  setting("directories", "handlers", path, "0.5.0", "Operator handlers.", {
    default: "<sycamore>/handlers",
  }),
  setting("directories", "memory", path, "0.5.0", "Memory files.", {
    default: "<sycamore>/memory",
  }),
  setting("directories", "data", path, "0.5.0", "Database, secrets and other runtime data.", {
    default: "<sycamore>/data",
  }),
  setting(
    "directories",
    "addressBook",
    path,
    "0.12.0",
    "Contact bios. The key really is camelCase.",
    {
      default: "<sycamore>/address-book",
    },
  ),
  setting("directories", "docs", path, "0.45.0", "Where the bundled Sycamore docs are installed.", {
    default: "~/.local/share/sycamore/docs",
  }),
  setting("directories", "helpers", path, "0.29.2", "Operator-written helpers.", {
    default: "~/helpers",
  }),
  setting("directories", "projects", path, "0.47.1", "The agent's project workspaces.", {
    default: "~/Projects",
  }),
  setting("directories", "documents", path, "0.5.0", "The agent's documents.", {
    default: "~/Documents",
  }),
  setting("directories", "downloads", path, "0.5.0", "Where uploads and downloads land.", {
    default: "~/Downloads",
  }),
  setting("directories", "pictures", path, "0.5.0", "The agent's pictures.", {
    default: "~/Pictures",
  }),
  setting("directories", "music", path, "0.5.0", "The agent's music.", { default: "~/Music" }),
  setting("directories", "videos", path, "0.5.0", "The agent's videos.", { default: "~/Videos" }),
  setting("directories", "tools", path, "0.28.0", "Renamed.", {
    status: SETTING_STATUS.retired,
    note: "renamed to helpers in 0.29.2; this name is ignored, so rename it",
  }),
  setting("directories", "workspaces", path, "0.28.0", "Renamed.", {
    status: SETTING_STATUS.retired,
    note: "replaced by projects; this name is ignored, so rename it",
  }),

  // ── [scheduler] ────────────────────────────────────────────────
  setting(
    "scheduler",
    "max_concurrent_runs",
    integer,
    "0.28.0",
    "Program runs that may run at once.",
    {
      default: "4",
    },
  ),
  setting(
    "scheduler",
    "fallback_tick_seconds",
    integer,
    "0.28.0",
    "How often the scheduler checks when idle.",
    {
      default: "60",
    },
  ),
  setting(
    "scheduler",
    "candidate_budget_per_tick",
    integer,
    "0.7.0",
    "Most due items considered per tick.",
    {
      default: "50",
    },
  ),
  setting(
    "scheduler",
    "shutdown_grace_seconds",
    integer,
    "0.7.0",
    "How long shutdown waits for running work.",
    {
      default: "30",
    },
  ),
  setting("scheduler", "trigger_retry_limit", integer, "0.7.0", "Attempts at a failing trigger.", {
    default: "3",
  }),
  setting(
    "scheduler",
    "trigger_retry_backoff_seconds",
    integer,
    "0.7.0",
    "Wait between trigger attempts.",
    {
      default: "30",
    },
  ),

  // ── [memory] ───────────────────────────────────────────────────
  setting("memory", "strategy", string, "0.28.0", "The memory strategy.", {
    default: "standard-2026-04",
  }),
  setting(
    "memory.consolidation",
    "model_alias",
    string,
    "0.28.0",
    "Model for consolidation and the dream.",
    {
      default: "fast",
    },
  ),
  setting(
    "memory.consolidation",
    "temperature",
    number,
    "0.28.0",
    "Temperature for consolidation.",
    {
      default: "0.2",
    },
  ),
  setting(
    "memory.consolidation",
    "threshold_tokens",
    integer,
    "0.28.0",
    "Consolidate a conversation past this many tokens.",
    {
      default: "8000",
    },
  ),
  setting(
    "memory.consolidation",
    "threshold_pct",
    number,
    "0.28.0",
    "Or past this share of the model's context window.",
    {
      default: "unset",
    },
  ),
  setting(
    "memory.consolidation",
    "target_pct",
    number,
    "0.28.0",
    "Shrink a consolidated conversation to this share.",
    {
      default: "40",
    },
  ),
  setting(
    "memory.consolidation",
    "min_keep_turns",
    integer,
    "0.14.0",
    "Turns always kept live after consolidating.",
    {
      default: "8",
    },
  ),
  setting("memory.consolidation", "idle_timeout_minutes", integer, "0.28.0", "Never read.", {
    status: UNUSED,
    note: "delete it",
  }),
  setting(
    "memory.compression",
    "enabled",
    boolean,
    "0.28.0",
    "Whether large old turns are compressed.",
    {
      default: "true",
    },
  ),
  setting("memory.compression", "model_alias", string, "0.28.0", "Model for compression.", {
    default: "fast",
  }),
  setting(
    "memory.compression",
    "hot_buffer_size",
    integer,
    "0.28.0",
    "Recent turns never compressed.",
    {
      default: "3",
    },
  ),
  setting("memory.short_term", "max_age_hours", integer, "0.28.0", "Never read.", {
    status: UNUSED,
    note: "delete it",
  }),
  setting("memory.short_term", "max_size_kb", integer, "0.28.0", "Never read.", {
    status: UNUSED,
    note: "delete it",
  }),
  setting("memory.long_term", "max_size_kb", integer, "0.28.0", "Never read.", {
    status: UNUSED,
    note: "delete it",
  }),
  setting(
    "memory.long_term",
    "max_daily_files",
    integer,
    "0.43.0",
    "Dailies kept before the decant files the oldest.",
    {
      default: "14",
    },
  ),
  setting(
    "memory.long_term",
    "decant_batch_size",
    integer,
    "0.43.0",
    "Dailies decanted per housekeeping run.",
    {
      default: "4",
    },
  ),
  setting(
    "memory.long_term",
    "misc_promote_bullets",
    integer,
    "0.43.0",
    "A misc.md subsection this long becomes a topic.",
    {
      default: "10",
    },
  ),
  setting(
    "memory.long_term",
    "pin_budget_tokens",
    integer,
    "0.52.0",
    "Tokens of pinned topics loaded per request.",
    {
      default: "16384",
    },
  ),
  setting(
    "memory.long_term",
    "recent_dailies_days",
    integer,
    "0.52.0",
    "Dailies from this many recent days load in full.",
    {
      default: "3",
    },
  ),
  setting(
    "memory.long_term",
    "topic_max_tokens",
    integer,
    "0.52.0",
    "A topic past this size is split.",
    {
      default: "3072",
    },
  ),
  setting("memory.core", "max_tokens", integer, "0.54.0", "Core memory's size budget.", {
    default: "6000",
  }),
  setting(
    "memory.dream",
    "schedule",
    string,
    "0.28.0",
    "Never read: the dream runs from its systemd timer.",
    {
      status: UNUSED,
      note: "the dream's schedule is sycamore-dream.timer; delete it",
    },
  ),
  setting("memory.dream", "emergency_threshold_kb", integer, "0.28.0", "Never read.", {
    status: UNUSED,
    note: "delete it",
  }),

  // ── [vault], [housekeeping], [backup] ──────────────────────────
  setting("vault", "retention_days", integer, "0.40.0", "Delete vault versions older than this.", {
    default: "90",
  }),
  setting("vault", "min_keep", integer, "0.40.0", "Always keep this many versions per file.", {
    default: "10",
  }),
  setting("housekeeping", "enabled", boolean, "0.40.0", "Whether housekeeping runs.", {
    default: "false",
    decide: true,
  }),
  setting("housekeeping", "model", string, "0.40.0", "Model alias for housekeeping.", {
    default: "fast",
  }),
  setting("housekeeping", "temperature", number, "0.40.0", "Temperature for housekeeping.", {
    default: "0.2",
  }),
  setting(
    "housekeeping",
    "max_tokens",
    integer,
    "0.40.0",
    "Output budget for a housekeeping call.",
    {
      default: "8192",
    },
  ),
  setting(
    "housekeeping",
    "min_dream_sections",
    integer,
    "0.40.0",
    "Dream sections a bio needs before it's tidied.",
    {
      default: "3",
    },
  ),
  setting("housekeeping", "targets", stringList, "0.41.0", "Which housekeeping passes run.", {
    default: '["bios"]',
    decide: true,
  }),
  setting(
    "housekeeping",
    "rollup_max_tokens",
    integer,
    "0.43.0",
    "Output budget for a long-term decant call.",
    {
      default: "16384",
    },
  ),
  setting(
    "housekeeping",
    "ephemeral_conversation_retention_days",
    integer,
    "0.48.0",
    "Keep finished program conversations this long.",
    {
      default: "14",
    },
  ),
  setting(
    "housekeeping",
    "monologue_retention_days",
    integer,
    "0.57.0",
    "Keep finished inner monologues this long.",
    {
      default: "30",
    },
  ),
  setting(
    "housekeeping",
    "terminal_program_retention_days",
    integer,
    "0.48.0",
    "Keep finished programs this long.",
    {
      default: "30",
    },
  ),
  setting(
    "housekeeping",
    "shell_output_retention_hours",
    integer,
    "0.48.0",
    "Keep saved shell output this long.",
    {
      default: "24",
    },
  ),
  setting(
    "housekeeping",
    "capture_retention_hours",
    integer,
    "0.53.0",
    "Keep request captures this long.",
    {
      default: "168",
    },
  ),
  setting(
    "housekeeping",
    "self_notes_retention_days",
    integer,
    "0.55.0",
    "Keep read notes to self this long.",
    {
      default: "14",
    },
  ),
  setting(
    "housekeeping",
    "tempfiles_retention_hours",
    integer,
    "0.67.0",
    "Keep editor backup files this long.",
    {
      default: "24",
    },
  ),
  setting("housekeeping", "core_min_growth_tokens", integer, "0.41.0", "Retired.", {
    status: SETTING_STATUS.retired,
    note: "ignored since 0.54.0: core is tidied whenever it has unfiled facts or is over budget; delete it",
  }),
  setting("backup", "dir", path, "0.59.0", "Where backups go. Backups are off until it's set.", {
    decide: true,
  }),
  setting(
    "backup",
    "extra_dirs",
    stringList,
    "0.59.0",
    "More directories under your home to back up.",
  ),
  setting(
    "backup",
    "excludes",
    stringList,
    "0.59.0",
    "Patterns left out of backups (replaces the built-in list).",
  ),
  setting("backup", "snapshot_max_days", integer, "0.59.0", "Keep snapshots this long.", {
    default: "60",
  }),

  // ── [hub], [components], [uploads] ─────────────────────────────
  setting("hub", "url", string, "0.60.0", "sycamore-hub's address, for components.", {
    decide: true,
  }),
  setting("hub", "token_secret", string, "0.60.0", "The stored secret holding the hub token.", {
    default: "socials_token",
  }),
  setting(
    "components",
    "cache_keep",
    integer,
    "0.60.0",
    "Old releases kept per component for rollback.",
    {
      default: "3",
    },
  ),
  setting(
    "uploads",
    "enabled",
    boolean,
    "0.64.0",
    "Whether people can send the agent files from sycamore-web.",
    {
      default: "false",
      decide: true,
    },
  ),
  setting("uploads", "max_bytes", integer, "0.64.0", "Largest file accepted.", {
    default: "10 MiB",
  }),
  setting("uploads", "extensions", stringList, "0.64.0", "File types accepted."),
  setting("uploads", "scan", string, "0.64.0", "clamdscan, clamscan or off.", {
    default: "clamdscan",
  }),
  setting(
    "uploads",
    "reminder_hours",
    integer,
    "0.64.0",
    "How long the agent is reminded to file an upload.",
    {
      default: "24",
    },
  ),
  setting(
    "uploads",
    "reminder_max_messages",
    integer,
    "0.64.0",
    "Most messages that carry the reminder.",
    {
      default: "5",
    },
  ),

  // ── [forms] ────────────────────────────────────────────────────
  setting(
    "forms",
    "enabled",
    boolean,
    "1.1.0",
    "Whether the agent can open input forms in chat clients that show them.",
    { default: "true" },
  ),
  setting("forms", "expiry_minutes", integer, "1.1.0", "How long a form waits for an answer.", {
    default: "60",
  }),

  // ── [attachments] ──────────────────────────────────────────────
  setting(
    "attachments",
    "enabled",
    boolean,
    "0.69.0",
    "Whether the agent can attach files to its chat replies.",
    {
      default: "false",
      decide: true,
    },
  ),
  setting("attachments", "max_bytes", integer, "0.69.0", "Largest file the agent can attach.", {
    default: "10 MiB",
  }),
  setting("attachments", "retention_days", integer, "0.69.0", "Days an attached copy is kept.", {
    default: "7",
  }),
  setting(
    "attachments",
    "max_per_conversation",
    integer,
    "0.69.0",
    "Most live attachments in one conversation.",
    {
      default: "50",
    },
  ),
  setting("attachments", "extensions", stringList, "0.69.0", "File types the agent can attach."),

  // ── [context_toc], [monologue], [daydream] ─────────────────────
  setting("context_toc", "dirs", stringList, "0.45.0", "Directories whose TOC.md the agent sees."),
  setting("context_toc", "max_tokens_per_toc", integer, "0.45.0", "Largest TOC.md injected.", {
    default: "2000",
  }),
  setting(
    "monologue",
    "enabled",
    boolean,
    "0.55.0",
    "Whether the agent keeps an inner monologue.",
    {
      default: "true",
      decide: true,
    },
  ),
  setting("monologue", "note_max_tokens", integer, "0.55.0", "Longest note to self.", {
    default: "80",
  }),
  setting(
    "monologue",
    "notes_per_conversation_per_day",
    integer,
    "0.55.0",
    "Notes one conversation may leave a day.",
    {
      default: "5",
    },
  ),
  setting("monologue", "max_pending_notes", integer, "0.55.0", "Unread notes allowed at once.", {
    default: "50",
  }),
  setting(
    "daydream",
    "enabled",
    boolean,
    "0.55.0",
    "Whether daydream programs run when the agent is idle.",
    {
      default: "true",
      decide: true,
    },
  ),
  setting("daydream", "idle_minutes", integer, "0.55.0", "Idle time before a daydream.", {
    default: "20",
  }),
  setting("daydream", "min_gap_minutes", integer, "0.55.0", "Least time between daydreams.", {
    default: "60",
  }),
  setting("daydream", "max_per_day", integer, "0.55.0", "Most daydreams a day.", { default: "8" }),
  setting("daydream", "window", string, "0.55.0", "The hours daydreams may run, HH:MM-HH:MM.", {
    default: "09:00-21:00",
  }),
  setting(
    "daydream",
    "periods",
    tableList,
    "0.57.0",
    "Several daydream windows, each with its own timings.",
  ),
  setting("daydream.periods[]", "window", string, "0.57.0", "This period's hours, HH:MM-HH:MM."),
  setting(
    "daydream.periods[]",
    "idle_minutes",
    integer,
    "0.57.0",
    "Idle time before a daydream in this period.",
  ),
  setting(
    "daydream.periods[]",
    "min_gap_minutes",
    integer,
    "0.57.0",
    "Least time between daydreams in this period.",
  ),

  // ── [capture], [gateways], [mcp], [activity], [secrets] ────────
  setting("capture", "iterations", boolean, "0.28.0", "Never read.", {
    status: UNUSED,
    note: "delete it",
  }),
  setting("capture", "triggers", boolean, "0.28.0", "Save each trigger's request for debugging.", {
    default: "false",
  }),
  setting(
    "gateways.chat",
    "inbound_media_paths",
    stringList,
    "0.34.0",
    "Directories whose images attach to chat messages.",
  ),
  setting(
    "mcp",
    "health_check_interval_seconds",
    integer,
    "0.35.1",
    "How often MCP servers are rechecked.",
    {
      default: "3600",
    },
  ),
  setting("mcp", "request_timeout_seconds", integer, "0.35.1", "Time limit per MCP request.", {
    default: "30",
  }),
  setting("mcp", "servers", tableList, "0.35.1", "Remote MCP servers to connect to."),
  setting(
    "mcp.servers[]",
    "name",
    string,
    "0.35.1",
    "A unique name; its tools are prefixed with it.",
  ),
  setting("mcp.servers[]", "url", string, "0.35.1", "The server's http(s) address."),
  setting("mcp.servers[]", "enabled", boolean, "0.35.1", "Whether to connect to it.", {
    default: "true",
  }),
  setting("activity", "hook", path, "0.39.0", "A script run when the agent goes busy or idle."),
  setting("activity", "hook_timeout_ms", integer, "0.39.0", "Time limit for the hook.", {
    default: "5000",
  }),
  setting(
    "activity.mqtt",
    "broker_url",
    string,
    "0.39.0",
    "MQTT broker for activity signals. Off until set.",
  ),
  setting("activity.mqtt", "username", string, "0.39.0", "MQTT username."),
  setting("activity.mqtt", "password", string, "0.39.0", "MQTT password."),
  setting(
    "activity.mqtt",
    "topic_prefix",
    string,
    "0.39.0",
    "Topic prefix, such as sycamore/zee.",
    {
      default: "sycamore",
    },
  ),
  setting("activity.mqtt", "qos", integer, "0.39.0", "MQTT quality of service, 0, 1 or 2.", {
    default: "0",
  }),
  setting("secrets", "backend", string, "0.29.0", "How secrets are stored.", {
    default: "encrypted-file",
  }),
  setting("secrets", "file", path, "0.29.0", "The encrypted secrets file.", {
    default: "<data>/secrets.enc",
  }),
  setting(
    "secrets",
    "passphrase",
    string,
    "0.31.0",
    "Unlocks the secrets file. Secrets are off until it's set.",
  ),

  // ── [providers] ────────────────────────────────────────────────
  setting("providers.<name>", "api_key", string, "0.28.0", "The provider's API key."),
  setting(
    "providers.<name>",
    "base_url",
    string,
    "0.28.0",
    "A local provider's address; setting it declares the provider.",
  ),
  setting(
    "providers.<name>",
    "protocol",
    string,
    "0.28.0",
    "A local provider's protocol. Only ollama-native works.",
    {
      default: "ollama-native",
    },
  ),
  setting(
    "providers.<name>.models.<id>",
    "context_tokens",
    integer,
    "0.28.0",
    "Override a model's context window.",
  ),
  setting(
    "providers.<name>.models.<id>",
    "modalities",
    string,
    "0.28.0",
    "Override what a model accepts, such as text+image.",
  ),

  // ── [http], [database], [log], [chat] ──────────────────────────
  setting("http", "enabled", boolean, "0.63.0", "Whether the HTTP listener runs.", {
    default: "false",
  }),
  setting("http", "host", string, "0.31.0", "Address the HTTP listener binds.", {
    default: "127.0.0.1",
  }),
  setting("http", "port", integer, "0.31.0", "Port the HTTP listener binds.", { default: "3000" }),
  setting("database", "client", string, "0.31.0", "better-sqlite3, pg or mysql2.", {
    default: "better-sqlite3",
  }),
  setting("database", "file", path, "0.31.0", "The SQLite file.", {
    default: "<data>/sycamore.sqlite",
  }),
  setting("database", "connection", string, "0.31.0", "Connection string for pg or mysql2."),
  setting("log", "level", string, "0.31.0", "debug, info, warn or error.", { default: "info" }),
  setting(
    "log",
    "startup_summary",
    boolean,
    "0.31.0",
    "Print a summary of the config at startup.",
    {
      default: "on in development",
    },
  ),
  setting("chat", "max_tool_rounds", integer, "0.47.9", "Tool rounds one chat turn may take.", {
    default: "20",
  }),
  setting(
    "chat",
    "auto_title_after_turns",
    integer,
    "0.19.0",
    "Title a conversation after this many turns; 0 turns it off.",
    {
      default: "3",
    },
  ),
  setting("chat", "auto_title_model", string, "0.19.0", "Model alias for titles.", {
    default: "fast",
  }),
  setting(
    "chat",
    "show_program_conversations",
    boolean,
    "0.48.1",
    "List program conversations in chat clients.",
    {
      default: "false",
    },
  ),
  setting(
    "chat",
    "show_monologue_conversations",
    boolean,
    "0.55.0",
    "List inner monologues in chat clients.",
    {
      default: "false",
    },
  ),
  setting(
    "chat",
    "since_previous_minutes",
    integer,
    "0.61.0",
    "Gap after which a message says how long it's been.",
    {
      default: "60",
    },
  ),
  setting("chat", "socket_path", path, "0.31.0", "The chat socket.", {
    default: "/var/sycamore/<user>.sock",
  }),
  setting("chat", "socket_group", string, "0.40.1", "Group to give the chat socket."),
  setting(
    "chat",
    "operators",
    stringList,
    "0.71.0",
    "Logins that may run operator-only chat commands (/dream).",
    { default: "[] (nobody)" },
  ),

  // ── [tasks]: replaced by programs ──────────────────────────────
  setting("tasks", "workspace_root", path, "0.28.0", "Deprecated.", {
    status: SETTING_STATUS.deprecated,
    note: "use [directories] projects instead",
  }),
  setting(
    "tasks",
    "default_iteration_cadence_seconds",
    integer,
    "0.28.0",
    "Never read: tasks became programs.",
    {
      status: UNUSED,
      note: "programs replaced tasks; delete it",
    },
  ),
];

export const RETIRED_SECTIONS: readonly RetiredSection[] = [
  {
    section: "gateways.whatsapp",
    retired: "0.63.0",
    note: "WhatsApp was removed in 0.63.0 and the daemon won't start with this section; delete it",
  },
  {
    section: "gateways.whatsapp.inter_agent",
    retired: "0.63.0",
    note: "WhatsApp was removed in 0.63.0; delete this section",
  },
];

/** Strip a pre-release suffix and compare two versions numerically: -1, 0 or 1. */
export function compareVersions(left: string, right: string): number {
  const parts = (version: string): number[] => {
    const release = version.split("-")[0] ?? "";
    return release.split(".").map((part) => Number(part));
  };
  const leftParts = parts(left);
  const rightParts = parts(right);
  let comparison = 0;
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) {
      comparison = Math.sign(difference);
      break;
    }
  }
  return comparison;
}

/** A registry section as path segments: `aliases.<name>` becomes ["aliases", "<name>"]. */
function patternSegments(pattern: string): string[] {
  return pattern.split(".");
}

/**
 * Whether a concrete section (as path segments, so a quoted model id with a
 * dot in it stays one segment) matches a registry section such as
 * `aliases.<name>`. A placeholder matches any one segment.
 */
export function sectionMatches(pattern: string, concrete: readonly string[]): boolean {
  const parts = patternSegments(pattern);
  if (parts.length !== concrete.length) return false;
  return parts.every((part, index) => {
    const isPlaceholder = /^<[a-z]+>$/.test(part);
    return isPlaceholder || part === concrete[index];
  });
}

/** The registry entry for a setting in a concrete section, if there is one. */
export function findSetting(
  concreteSection: readonly string[],
  key: string,
): SettingDefinition | undefined {
  const inSection = SETTINGS.filter((entry) => sectionMatches(entry.section, concreteSection));
  return (
    inSection.find((entry) => entry.key === key) ??
    inSection.find((entry) => entry.key === "<name>")
  );
}

/** Whether a concrete section is (or is inside) a retired section. */
export function findRetiredSection(concreteSection: readonly string[]): RetiredSection | undefined {
  return RETIRED_SECTIONS.find((retired) => {
    const parts = patternSegments(retired.section);
    return parts.every((part, index) => concreteSection[index] === part);
  });
}
