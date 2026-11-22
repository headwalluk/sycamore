/**
 * Canonical names of the built-in tools, plus the conservative default
 * set `sycamore onboard` enables out of the box.
 *
 * This mirrors the tools registered in `src/app.ts`. It exists as a
 * standalone constant so the onboard wizard — a config-free slim entry
 * that never constructs the full `ToolRegistry` — can render its
 * end-of-run tool-status summary (green = enabled, yellow =
 * available-but-off) without booting the daemon. Keep it in sync with
 * the `registry.register(...)` calls in `src/app.ts`; the onboard test
 * asserts the default set is a subset of this list.
 *
 * MCP / dynamically-discovered tools are deliberately absent — they
 * don't exist at onboard time.
 */

export const BUILTIN_TOOL_NAMES = [
  "backup_create",
  "backup_restore",
  "backup_search",
  "calculate",
  "catalog_read",
  "chat_attach",
  "contact_note_add",
  "contact_search",
  "contact_show",
  "date_time",
  "directories",
  "file_list",
  "file_read",
  "file_write",
  "network_info",
  "note_to_self",
  "package_info",
  "random",
  "service_status",
  "shell_exec",
  "web_fetch",
  "web_search",
] as const;

/**
 * The conservative, mostly read-only set onboard enables by default.
 * `shell_exec` and `file_write` are deliberately OFF — the operator opts
 * in later. `web_search` is added at runtime ONLY when a Brave key is
 * supplied (a tool that can't work must not be enabled).
 */
export const DEFAULT_ONBOARD_TOOLS = [
  "calculate",
  "date_time",
  "random",
  "contact_search",
  "contact_show",
  "directories",
  "network_info",
  "note_to_self",
  "package_info",
  "service_status",
  "file_read",
  "file_list",
] as const;
