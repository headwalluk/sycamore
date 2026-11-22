/**
 * Provider cache-control helpers.
 *
 * Anthropic's prompt cache works by ordered prefix matching. Marking a
 * block (system text, tool definition, content block) with
 * `cache_control: { type: "ephemeral" }` establishes a cache breakpoint
 * — everything in the prompt up to and including that block becomes
 * cached. Up to 4 breakpoints are supported.
 *
 * For Sycamore, the `tools[]` array is a near-perfect cache candidate:
 * it changes only on operator config edit + agent restart, never within
 * a session. Yet without an explicit hint, every request pays the full
 * tool-definition input-token cost (which can be 5k+ tokens once
 * per-tool safety fragments are folded in).
 *
 * The convention this module enforces: mark the LAST tool with
 * `cacheControl: "ephemeral"`. That single breakpoint covers the whole
 * tools array. Each request builder (chat, task, handler) calls
 * `markLastToolForCache()` on its tools array before returning the
 * canonical request; the Anthropic provider adapter translates the
 * hint into the API's `cache_control` field.
 */

import type { CanonicalToolDef } from "./types.js";

/**
 * Return a copy of `tools` with the last element marked for ephemeral
 * caching. Empty input is returned as-is. Already-marked input is
 * returned unchanged (idempotent). Caller should treat the return as a
 * fresh array — this function does not mutate.
 */
export function markLastToolForCache(tools: CanonicalToolDef[]): CanonicalToolDef[] {
  if (tools.length === 0) return tools;
  const lastIdx = tools.length - 1;
  if (tools[lastIdx].cacheControl === "ephemeral") return tools;
  return tools.map((t, i) => (i === lastIdx ? { ...t, cacheControl: "ephemeral" } : t));
}
