/**
 * Helper and component checks: every helper's README.md (or SKILL.md)
 * frontmatter parses, because a helper whose frontmatter doesn't is invisible
 * to the agent; and installed components' markers.
 *
 * Sycamore's helper scanner (`src/helpers/scan.ts`) imports the logger, so
 * doctor walks the directory itself and uses only the parser.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readMarker } from "../../components/marker.js";
import { parseHelperMetadata } from "../../helpers/parse.js";
import type { HelperMetadataFile } from "../../helpers/types.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

const METADATA_FILES: readonly HelperMetadataFile[] = ["README.md", "SKILL.md"];

function helperDirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}

export function helperResults(root: string, configuredHub: string | undefined): CheckResult[] {
  const slugs = helperDirectories(root);
  if (slugs.length === 0) {
    return [{ status: CHECK_STATUS.info, message: `no helpers in ${root}` }];
  }

  const results: CheckResult[] = [];
  let working = 0;
  const otherHubs = new Map<string, string[]>();
  for (const slug of slugs) {
    const dirPath = join(root, slug);
    const metadataFile = METADATA_FILES.find((name) => existsSync(join(dirPath, name)));
    if (!metadataFile) {
      results.push({
        status: CHECK_STATUS.info,
        message: `${slug}/ has no README.md, so the agent doesn't see it as a helper`,
      });
      continue;
    }
    const parsed = parseHelperMetadata({
      slug,
      dirPath,
      metadataFile,
      raw: readFileSync(join(dirPath, metadataFile), "utf-8"),
    });
    if (parsed.kind === "failure") {
      results.push({
        status: CHECK_STATUS.warn,
        message: `${slug}'s ${metadataFile} doesn't parse (${parsed.reason}${parsed.detail ? `: ${parsed.detail}` : ""}), so the agent can't see this helper`,
        fix: `fix the frontmatter at the top of ${join(dirPath, metadataFile)}`,
      });
      continue;
    }
    working += 1;

    const marker = readMarker(dirPath);
    const isFromAnotherHub =
      marker !== null && configuredHub !== undefined && marker.hub !== configuredHub;
    if (marker && isFromAnotherHub) {
      otherHubs.set(marker.hub, [...(otherHubs.get(marker.hub) ?? []), slug]);
    }
  }

  results.unshift({
    status: CHECK_STATUS.ok,
    message: `${working} helper(s) the agent can see, in ${root}`,
  });
  for (const [hub, components] of otherHubs) {
    results.push({
      status: CHECK_STATUS.info,
      message: `${components.join(", ")} came from ${hub}, not the configured hub; harmless, as updates come from [hub] url, and the next update rewrites it`,
    });
  }
  return results;
}

export const helpersGroup: CheckGroup = {
  name: "Helpers",
  run: (ctx: DoctorContext) => {
    const results = helperResults(ctx.dirs.helpers, ctx.toml.parsed?.hub.url?.replace(/\/+$/, ""));
    if (!ctx.dirsFromConfig) {
      results.unshift({
        status: CHECK_STATUS.info,
        message: "the config didn't load, so this is the default helpers directory",
      });
    }
    return results;
  },
};
