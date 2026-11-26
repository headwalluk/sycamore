/**
 * Component commands (M54): helpers shared through sycamore-hub's registry.
 *
 *   sycamore components search [query]            — components on the hub
 *   sycamore components info <component>          — one component and its releases
 *   sycamore components list                      — what's installed here
 *   sycamore components outdated                  — ask the hub what's changed; change nothing
 *   sycamore components install <component>[@v]   — install a published release
 *   sycamore components update [component]        — install available updates
 *   sycamore components rollback <component>[@v]  — reinstall an earlier release from the cache
 *   sycamore components pin|unpin <component>     — hold a component at its release, or stop
 *   sycamore components remove <component>        — move an installed component aside
 *   sycamore components verify                    — check installed files against their markers
 *   sycamore components publish <dir>             — register, upload and submit a release
 *   sycamore components releases <component>      — every release, as the owner sees them
 *
 * A component is written `helper/<slug>` or just `<slug>`. Configured by
 * `[hub]` and `[components]` in sycamore.toml; every command refuses when
 * `[hub] url` is unset. Errors go to stderr with a non-zero exit.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Command } from "commander";

import { config } from "../../config/index.js";
import { createHubClient, type HubRelease } from "../../components/hub-client.js";
import { withComponentsLock } from "../../components/install.js";
import { managedOnly, scanInstalled } from "../../components/installed.js";
import { writeStarterManifest } from "../../components/manifest.js";
import {
  adoptComponent,
  checkInstalled,
  installComponent,
  parseComponentRef,
  removeComponent,
  rollbackComponent,
  setPinned,
  updateComponents,
  type OperationContext,
  type UpdateSummary,
} from "../../components/operations.js";
import { resolveComponentPaths } from "../../components/paths.js";
import { publishComponent } from "../../components/publish.js";
import { setupCommand } from "../../forms/helper-forms.js";
import { tryResolveHelper } from "../../helpers/scan.js";
import { kv, table, truncate } from "../format.js";

const CLI_HOLDER = "cli";
const DESCRIPTION_COLUMN_CHARS = 60;

/** Run a command body, turning a throw into a stderr message and exit 1. */
async function runCommand(body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

function requireHubUrl(): string {
  if (config.hub === undefined) {
    throw new Error(
      'Components are off: [hub] url is not set in sycamore.toml. Set it (e.g. url = "http://sycamorehub.local:4020") to turn them on.',
    );
  }
  return config.hub.url;
}

async function operationContext(): Promise<OperationContext> {
  const hubUrl = requireHubUrl();
  return {
    client: await createHubClient(),
    paths: resolveComponentPaths(),
    hubUrl,
    cacheKeep: config.components.cacheKeep,
  };
}

function printChecks(release: HubRelease): void {
  const results = release.checks?.results ?? [];
  if (results.length > 0) {
    console.log(
      table(
        ["Check", "Result", "Detail"],
        results.map((check) => [check.name, check.result, check.detail ?? ""]),
      ),
    );
  }
  const flags = release.flags ?? [];
  if (flags.length > 0) {
    const listed = flags.map((flag) => (flag.detail ? `${flag.code} (${flag.detail})` : flag.code));
    console.log(`\nFlags: ${listed.join(", ")}`);
  }
}

export function printUpdateSummary(summary: UpdateSummary): void {
  for (const outcome of summary.updated) {
    console.log(`Updated ${outcome.slug}: ${outcome.previousVersion ?? "?"} → ${outcome.version}`);
  }
  for (const skipped of summary.skipped) {
    console.log(`Skipped ${skipped.slug}: ${skipped.reason}`);
  }
  for (const failed of summary.failed) {
    console.error(`Failed ${failed.slug}: ${failed.error}`);
  }
  if (summary.current.length > 0) {
    console.log(`Up to date: ${summary.current.join(", ")}`);
  }
}

export function registerComponentsCommands(program: Command): void {
  const group = program
    .command("components")
    .description("Helpers shared through sycamore-hub's component registry (M54)");

  group
    .command("search [query]")
    .description("List components on the hub, optionally matching a name or slug")
    .option("--type <type>", "only this component type")
    .action((query: string | undefined, opts: { type?: string }) =>
      runCommand(async () => {
        const { client } = await operationContext();
        const components = await client.listComponents({ q: query, type: opts.type });
        if (components.length === 0) {
          console.log("No components found.");
          return;
        }
        console.log(
          table(
            ["Component", "Name", "Latest", "Owner", "Description"],
            components.map((component) => [
              `${component.type}/${component.slug}`,
              component.name,
              component.latest_version ?? "—",
              component.owner ? `@${component.owner.handle}` : "—",
              truncate((component.description ?? "").split("\n")[0], DESCRIPTION_COLUMN_CHARS),
            ]),
          ),
        );
      }),
    );

  group
    .command("info <component>")
    .description("Show a component and its releases")
    .action((reference: string) =>
      runCommand(async () => {
        const { client } = await operationContext();
        const ref = parseComponentRef(reference);
        const found = await client.getComponent(ref.type, ref.slug);
        if (found === null)
          throw new Error(`No ${ref.type} "${ref.slug}" is registered on the hub`);
        const { component, releases } = found;
        console.log(
          kv([
            ["Component", `${component.type}/${component.slug}`],
            ["Name", component.name],
            ["Owner", component.owner ? `@${component.owner.handle}` : "—"],
            ["Latest", component.latest_version ?? "none published"],
          ]),
        );
        if (component.description) console.log(`\n${component.description}`);
        if (releases.length > 0) {
          console.log(
            `\n${table(
              ["Version", "Status", "Submitted", "Decided"],
              releases.map((release) => [
                release.version,
                release.status,
                release.submitted_at ?? "—",
                release.decided_at ?? "—",
              ]),
            )}`,
          );
        }
        if (component.latest_version) {
          const latest = await client.getRelease(ref.type, ref.slug, component.latest_version);
          const requires = Object.entries(latest?.requires ?? {}).filter(
            ([, names]) => names.length > 0,
          );
          if (requires.length > 0) {
            console.log(`\nRequires (${component.latest_version}):`);
            for (const [key, names] of requires) console.log(`  ${key}: ${names.join(", ")}`);
          }
        }
      }),
    );

  group
    .command("releases <component>")
    .description("Every release of a component you own, drafts and rejected ones included")
    .action((reference: string) =>
      runCommand(async () => {
        const { client } = await operationContext();
        const ref = parseComponentRef(reference);
        const found = await client.getComponent(ref.type, ref.slug);
        if (found === null)
          throw new Error(`No ${ref.type} "${ref.slug}" is registered on the hub`);
        if (found.releases.length === 0) {
          console.log("No releases yet.");
          return;
        }
        console.log(
          table(
            ["Version", "Status", "Created", "Submitted", "Decided"],
            found.releases.map((release) => [
              release.version,
              release.status,
              release.created_at,
              release.submitted_at ?? "—",
              release.decided_at ?? "—",
            ]),
          ),
        );
      }),
    );

  group
    .command("list")
    .description("List the helpers installed here: from the hub, and hand-made")
    .action(() =>
      runCommand(async () => {
        const paths = resolveComponentPaths();
        const entries = await scanInstalled(paths.helpersRoot);
        if (entries.length === 0) {
          console.log(`No helpers in ${paths.helpersRoot}.`);
          return;
        }
        console.log(
          table(
            ["Helper", "Version", "State"],
            entries.map((entry) => {
              if (entry.kind === "local") return [entry.slug, "—", "local (not from the hub)"];
              const states: string[] = [entry.isModified ? "modified" : "installed"];
              if (entry.marker.pinned) states.push("pinned");
              return [entry.marker.slug, entry.marker.version, states.join(", ")];
            }),
          ),
        );
      }),
    );

  group
    .command("verify")
    .description("Check every installed component's files against its install marker")
    .action(() =>
      runCommand(async () => {
        const paths = resolveComponentPaths();
        const managed = managedOnly(await scanInstalled(paths.helpersRoot));
        const modified = managed.filter((entry) => entry.isModified);
        for (const entry of managed) {
          const state = entry.isModified ? "MODIFIED" : "ok";
          console.log(`${entry.marker.slug} ${entry.marker.version}: ${state}`);
        }
        if (modified.length > 0) process.exitCode = 1;
      }),
    );

  group
    .command("outdated")
    .description("Ask the hub about every installed component; change nothing")
    .action(() =>
      runCommand(async () => {
        const context = await operationContext();
        const checked = await checkInstalled(context);
        if (checked.length === 0) {
          console.log("Nothing is installed from the hub.");
          return;
        }
        console.log(
          table(
            ["Helper", "Installed", "Result", "Latest", "Note"],
            checked.map((item) => [
              item.slug,
              item.answer.version,
              item.answer.result,
              item.answer.latest?.version ?? "—",
              [item.pinned ? "pinned" : "", item.isModified ? "modified" : "", item.answer.message]
                .filter((part) => part !== "")
                .join("; "),
            ]),
          ),
        );
      }),
    );

  group
    .command("install <component>")
    .description("Install a published release: the latest, or <component>@<version>")
    .option("--adopt", "keep a hand-made copy, if it exactly matches a published release")
    .option("--replace", "move a hand-made copy aside and install")
    .action((reference: string, opts: { adopt?: boolean; replace?: boolean }) =>
      runCommand(async () => {
        if (opts.adopt && opts.replace) throw new Error("Use --adopt or --replace, not both.");
        const context = await operationContext();
        const ref = parseComponentRef(reference);
        await withComponentsLock(context.paths, CLI_HOLDER, async () => {
          if (opts.adopt) {
            const adopted = await adoptComponent(context, ref);
            console.log(`Adopted ${ref.slug}: it matches ${adopted.version}. No files changed.`);
            return;
          }
          const outcome = await installComponent(
            context,
            ref,
            opts.replace ? "move_aside" : "keep",
          );
          console.log(`Installed ${outcome.slug} ${outcome.version}.`);
          if (outcome.movedAsideTo) console.log(`The previous copy is in ${outcome.movedAsideTo}.`);
          await printSetupHints(outcome.slug, join(context.paths.helpersRoot, outcome.slug));
        });
      }),
    );

  group
    .command("update [component]")
    .description("Install available updates: all of them, or just one")
    .action((reference: string | undefined) =>
      runCommand(async () => {
        const context = await operationContext();
        const only = reference === undefined ? undefined : parseComponentRef(reference);
        const summary = await withComponentsLock(context.paths, CLI_HOLDER, () =>
          updateComponents(context, only),
        );
        printUpdateSummary(summary);
        if (summary.failed.length > 0) process.exitCode = 1;
      }),
    );

  group
    .command("rollback <component>")
    .description(
      "Reinstall an earlier release from the local cache (the next lower, or @<version>)",
    )
    .action((reference: string) =>
      runCommand(async () => {
        const hubUrl = requireHubUrl();
        const paths = resolveComponentPaths();
        const ref = parseComponentRef(reference);
        const outcome = await withComponentsLock(paths, CLI_HOLDER, () =>
          rollbackComponent(paths, ref, { hubUrl, cacheKeep: config.components.cacheKeep }),
        );
        console.log(`Rolled ${outcome.slug} back to ${outcome.version}.`);
        console.log(
          `Pin it with \`sycamore components pin ${outcome.slug}\` to keep it there; otherwise the next update reinstalls the latest.`,
        );
      }),
    );

  for (const [name, pinned] of [
    ["pin", true],
    ["unpin", false],
  ] as const) {
    group
      .command(`${name} <component>`)
      .description(
        pinned
          ? "Hold a component at its installed release"
          : "Let a pinned component update again",
      )
      .action((reference: string) =>
        runCommand(async () => {
          const paths = resolveComponentPaths();
          const ref = parseComponentRef(reference);
          const version = setPinned(paths, ref, pinned);
          console.log(pinned ? `Pinned ${ref.slug} at ${version}.` : `Unpinned ${ref.slug}.`);
        }),
      );
  }

  group
    .command("remove <component>")
    .description("Move an installed component out of the helpers directory (kept, not deleted)")
    .action((reference: string) =>
      runCommand(async () => {
        const paths = resolveComponentPaths();
        const ref = parseComponentRef(reference);
        const movedTo = await withComponentsLock(paths, CLI_HOLDER, () =>
          removeComponent(paths, ref),
        );
        console.log(`Removed ${ref.slug}; the folder is in ${movedTo}.`);
      }),
    );

  group
    .command("publish <dir>")
    .description("Publish a release of the component in <dir>: register, upload, and submit")
    .option("--init", "write a starter component.json in <dir> and stop")
    .option("--version <version>", "the release's version; must match component.json")
    .option("--changelog <file>", "a Markdown file describing the release")
    .option("--draft", "upload and show the checks, but don't submit")
    .action(
      (
        dir: string,
        opts: { init?: boolean; version?: string; changelog?: string; draft?: boolean },
      ) =>
        runCommand(async () => {
          const folder = resolve(dir);
          if (opts.init) {
            const manifest = await writeStarterManifest(folder);
            console.log(`Wrote ${folder}/component.json for ${manifest.slug} ${manifest.version}.`);
            console.log(
              `Executables: ${manifest.executables.length > 0 ? manifest.executables.join(", ") : "none"}.`,
            );
            console.log(
              "Check it by hand before publishing: especially `executables`, and `requires` (commands, npm, pip), which is empty.",
            );
            return;
          }

          const hubUrl = requireHubUrl();
          const client = await createHubClient();
          const changelog =
            opts.changelog === undefined ? undefined : readFileSync(opts.changelog, "utf-8");
          const result = await publishComponent(client, hubUrl, folder, {
            version: opts.version,
            changelog,
            isDraftOnly: opts.draft === true,
          });

          if (result.isNewComponent) console.log(`Registered ${result.type}/${result.slug}.`);
          if (result.leftOut.length > 0) {
            console.log(`Left out editors' leftovers: ${result.leftOut.join(", ")}`);
          }
          console.log(`Uploaded ${result.slug} ${result.version}.\n`);
          printChecks(result.release);
          console.log("");
          if (result.isSubmitted) {
            console.log(
              `Submitted: ${result.slug} ${result.version} is ${result.release.status}, waiting for an approver on the hub.`,
            );
            console.log("This folder is now marked as running that release.");
          } else if (result.release.checks?.passed === true) {
            console.log("Not submitted (--draft). Run again without --draft to submit.");
          } else {
            console.log(
              "A check failed, so nothing was submitted and the release is still a draft. Fix the folder and run the same command again.",
            );
            process.exitCode = 1;
          }
        }),
    );
}

/** After an install, say how to open each of the helper's setup forms in chat. */
async function printSetupHints(slug: string, dirPath: string): Promise<void> {
  const outcome = await tryResolveHelper(slug, dirPath);
  const forms = outcome.kind === "ok" ? (outcome.helper.forms ?? []) : [];
  if (forms.length > 0) {
    console.log("");
    console.log(
      `To set it up, type this in a chat with the agent (it opens a form for the details):`,
    );
    for (const form of forms) {
      console.log(`  ${setupCommand(slug, form, forms.length === 1)}`);
    }
  }
}
