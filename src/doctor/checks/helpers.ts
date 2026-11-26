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
import { checkHelperForms } from "../../forms/helper-forms.js";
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

/** A warning for each helper form that isn't valid, so it can't be shown. */
export async function helperFormResults(root: string): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const slug of helperDirectories(root)) {
    const dirPath = join(root, slug);
    const metadataFile = METADATA_FILES.find((name) => existsSync(join(dirPath, name)));
    const parsed = metadataFile
      ? parseHelperMetadata({
          slug,
          dirPath,
          metadataFile,
          raw: readFileSync(join(dirPath, metadataFile), "utf-8"),
        })
      : undefined;
    const secrets = parsed?.kind === "success" ? parsed.helper.secrets : undefined;
    for (const form of parsed?.kind === "success" ? await checkHelperForms(dirPath, secrets) : []) {
      if (!form.ok) {
        results.push({
          status: CHECK_STATUS.warn,
          message: `${slug}'s "${form.name}" form isn't valid, so it can't be opened: ${form.problems.join("; ")}`,
          fix: `fix ${form.file}, then check it with: sycamore helpers validate ${slug}`,
        });
      }
    }
  }
  return results;
}

export const helpersGroup: CheckGroup = {
  name: "Helpers",
  run: async (ctx: DoctorContext) => {
    const results = helperResults(ctx.dirs.helpers, ctx.toml.parsed?.hub.url?.replace(/\/+$/, ""));
    results.push(...(await helperFormResults(ctx.dirs.helpers)));
    if (!ctx.dirsFromConfig) {
      results.unshift({
        status: CHECK_STATUS.info,
        message: "the config didn't load, so this is the default helpers directory",
      });
    }
    return results;
  },
};
