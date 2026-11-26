/**
 * date_time tool — return the current date, time, and timezone.
 *
 * A baseline utility tool that works without shell_exec. Critical for
 * read-only tool-server deployments where the central agent needs to
 * verify time/timezone on remote nodes (e.g. catching clock drift or
 * DST mismatches). Also useful for the local agent — LLMs have no
 * inherent sense of the current time.
 */

import { log } from "../lib/log.js";
import { HARD_FALLBACK_LOCALE } from "../locale/index.js";
import type { Tool, ToolContext, ToolResult } from "./types.js";

export interface DateTimeOutput {
  iso8601: string;
  date: string;
  time: string;
  timezone: string;
  utc_offset: string;
  day_of_week: string;
  unix_epoch: number;
}

export const dateTimeTool: Tool<Record<string, never>, DateTimeOutput> = {
  name: "date_time",
  description:
    "Return the current date, time, timezone, and UTC offset on this node. " +
    "No input required. Useful for checking the current time, detecting clock " +
    "drift, or verifying timezone/DST configuration.",

  input_schema: {
    type: "object",
    properties: {},
    required: [],
  },

  category: "system",
  capability_tags: [],
  required_scopes: ["chat"],
  available_in: ["conversation", "task_iteration", "handler", "always"],
  timeout_seconds: 5,
  cost_hint: "cheap",
  dev_only: false,
  mcp_exposable: true,

  toCanonicalSchema() {
    return {
      name: this.name,
      description: this.description,
      input_schema: this.input_schema,
    };
  },

  async handler(unusedInput: unknown, context?: ToolContext): Promise<ToolResult<DateTimeOutput>> {
    const now = new Date();
    const locale = context?.locale ?? HARD_FALLBACK_LOCALE;

    // Build a human-readable timezone name and UTC offset.
    const formatter = new Intl.DateTimeFormat(locale, { timeZoneName: "long" });
    const parts = formatter.formatToParts(now);
    const timezoneName = parts.find((p) => p.type === "timeZoneName")?.value ?? "Unknown";

    const offsetMinutes = now.getTimezoneOffset();
    const offsetSign = offsetMinutes <= 0 ? "+" : "-";
    const absMinutes = Math.abs(offsetMinutes);
    const offsetHours = String(Math.floor(absMinutes / 60)).padStart(2, "0");
    const offsetMins = String(absMinutes % 60).padStart(2, "0");
    const utcOffset = `${offsetSign}${offsetHours}:${offsetMins}`;

    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

    const result: DateTimeOutput = {
      iso8601: now.toISOString(),
      date: now.toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" }),
      time: now.toLocaleTimeString("en-GB", { hour12: false }),
      timezone: timezoneName,
      utc_offset: utcOffset,
      day_of_week: days[now.getDay()],
      unix_epoch: Math.floor(now.getTime() / 1000),
    };

    log.debug("date_time", result);

    return { success: true, content: result };
  },
};
