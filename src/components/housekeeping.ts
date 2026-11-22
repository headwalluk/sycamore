/**
 * The `components` housekeeping target (M54): install approved updates to the
 * components already installed here, overnight. It never installs a new
 * component, and skips pinned and locally modified ones. Deterministic; no
 * model call. The log is the only report for now.
 */

import { config } from "../config/index.js";
import { log } from "../lib/log.js";
import { createHubClient } from "./hub-client.js";
import { withComponentsLock } from "./install.js";
import { updateComponents, type UpdateSummary } from "./operations.js";
import { resolveComponentPaths } from "./paths.js";

const HOUSEKEEPING_HOLDER = "housekeeping";

/** Runs the target, and returns a one-line summary. Skips, with a warning, when `[hub] url` is unset. */
export async function runComponentsTarget(): Promise<string> {
  if (config.hub === undefined) {
    log.warn("components target skipped: [hub] url is not set in sycamore.toml");
    return "components: skipped ([hub] url is not set)";
  }
  const paths = resolveComponentPaths();
  const context = {
    client: await createHubClient(),
    paths,
    hubUrl: config.hub.url,
    cacheKeep: config.components.cacheKeep,
  };
  const summary = await withComponentsLock(paths, HOUSEKEEPING_HOLDER, () =>
    updateComponents(context),
  );
  logSummary(summary);
  return describeSummary(summary);
}

function logSummary(summary: UpdateSummary): void {
  for (const outcome of summary.updated) {
    log.info("component updated overnight", {
      slug: outcome.slug,
      from: outcome.previousVersion,
      to: outcome.version,
    });
  }
  for (const skipped of summary.skipped) {
    const isWorthAttention = !skipped.reason.startsWith("pinned");
    const fields = { slug: skipped.slug, reason: skipped.reason };
    if (isWorthAttention) log.warn("component not updated", fields);
    else log.info("component not updated", fields);
  }
}

export function describeSummary(summary: UpdateSummary): string {
  const parts = [
    `${summary.updated.length} updated`,
    `${summary.current.length} up to date`,
    `${summary.skipped.length} skipped`,
  ];
  if (summary.failed.length > 0) parts.push(`${summary.failed.length} failed`);
  return `components: ${parts.join(", ")}`;
}
