/**
 * Principal management commands.
 *
 * Principals are authenticated identities — the humans and systems
 * that interact with Sycamore. Each principal can own conversations,
 * tasks, and API keys.
 */

import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { Command } from "commander";
import type { Knex } from "knex";
import { table, kv, localWithRelative, relativeTime } from "../format.js";
import { ensureSelfContact } from "../../contacts/self-contact.js";
import { resolveDirectories } from "../../directories.js";

const VALID_KINDS = ["user", "gateway"] as const;

export function registerPrincipalCommands(program: Command, db: Knex): void {
  const cmd = program.command("principal").description("Manage principals (users, gateways)");

  cmd
    .command("list")
    .description("List all principals")
    .action(async () => {
      const rows = await db("principals").orderBy("created_at", "asc");
      if (rows.length === 0) {
        console.log("No principals found.");
        return;
      }

      const data = rows.map(
        (r: { id: string; kind: string; display_name: string; created_at: string }) => [
          r.id,
          r.kind,
          r.display_name,
          relativeTime(r.created_at),
        ],
      );
      console.log(table(["ID", "Kind", "Name", "Created"], data));
    });

  cmd
    .command("show <id>")
    .description("Show principal details")
    .action(async (id: string) => {
      const row = await db("principals").where("id", id).first();
      if (!row) {
        console.error(`Principal "${id}" not found.`);
        process.exitCode = 1;
        return;
      }

      const conversationCount = await db("conversations")
        .where("principal_id", id)
        .count("* as count")
        .first();

      const keyCount = (await db.schema.hasTable("api_keys"))
        ? await db("api_keys")
            .where("principal_id", id)
            .whereNull("revoked_at")
            .count("* as count")
            .first()
        : { count: 0 };

      console.log(
        kv([
          ["ID", row.id as string],
          ["Kind", row.kind as string],
          ["Name", row.display_name as string],
          ["Created", localWithRelative(row.created_at as string)],
          ["Conversations", String((conversationCount?.count as number) ?? 0)],
          ["Active API keys", String((keyCount?.count as number) ?? 0)],
        ]),
      );
    });

  cmd
    .command("create")
    .description("Create a new principal")
    .requiredOption("--name <display_name>", "Display name")
    .option("--kind <kind>", "Principal kind (user or gateway)", "user")
    .option(
      "--json",
      "Emit the created principal as JSON (machine-readable; used by `sycamore onboard`)",
    )
    .action(async (opts: { name: string; kind: string; json?: boolean }) => {
      if (!VALID_KINDS.includes(opts.kind as (typeof VALID_KINDS)[number])) {
        console.error(`Invalid kind "${opts.kind}". Must be one of: ${VALID_KINDS.join(", ")}`);
        process.exitCode = 1;
        return;
      }

      const id = randomUUID();
      const contact = await db.transaction(async (trx) => {
        await trx("principals").insert({
          id,
          kind: opts.kind,
          display_name: opts.name,
          auth_metadata: "{}",
          created_at: new Date().toISOString(),
        });

        // Self-contact invariant (M27.1). User-kind principals get a
        // paired contact so per-contact short-term memory has a stable
        // id to key on. Gateway-kind principals (daemons, not humans)
        // don't need one — they never hold conversations themselves.
        if (opts.kind === "user") {
          return ensureSelfContact(trx, { id, display_name: opts.name });
        }
        return null;
      });

      // Placeholder bio file for newly-minted user principals. Matches
      // the operator ergonomics of `sycamore contact create`. Kept
      // outside the transaction — filesystem writes shouldn't roll back.
      let bioFullPath: string | null = null;
      if (contact) {
        const dirs = resolveDirectories();
        const bioPath = contact.bio_path ?? `${contact.slug}.md`;
        bioFullPath = join(dirs.addressBook, bioPath);
        if (!existsSync(bioFullPath)) {
          mkdirSync(dirname(bioFullPath), { recursive: true });
          writeFileSync(
            bioFullPath,
            `# ${opts.name}\n\n## Bio\n\n_(Edit this file to describe ${opts.name}.)_\n`,
            "utf-8",
          );
        }
      }

      if (opts.json) {
        console.log(
          JSON.stringify({
            id,
            kind: opts.kind,
            name: opts.name,
            self_contact_id: contact?.id ?? null,
            self_contact_slug: contact?.slug ?? null,
            bio_file: bioFullPath,
          }),
        );
        return;
      }

      console.log(`Principal created.\n`);
      const fields: Array<[string, string]> = [
        ["ID", id],
        ["Kind", opts.kind],
        ["Name", opts.name],
      ];
      if (contact) {
        fields.push(["Self-contact ID", contact.id]);
        fields.push(["Self-contact slug", contact.slug]);
        if (bioFullPath) fields.push(["Bio file", bioFullPath]);
      }
      console.log(kv(fields));
    });

  cmd
    .command("delete <id>")
    .description("Delete a principal")
    .option("--force", "Skip confirmation")
    .action(async (id: string, opts: { force?: boolean }) => {
      const row = await db("principals").where("id", id).first();
      if (!row) {
        console.error(`Principal "${id}" not found.`);
        process.exitCode = 1;
        return;
      }

      if ((row.kind as string) === "system") {
        console.error("Cannot delete the system principal.");
        process.exitCode = 1;
        return;
      }

      // Check for dependent data.
      const conversations = await db("conversations")
        .where("principal_id", id)
        .count("* as count")
        .first();
      const convCount = (conversations?.count as number) ?? 0;

      if (convCount > 0 && !opts.force) {
        console.error(
          `Principal "${row.display_name}" has ${convCount} conversation(s). Use --force to delete anyway.`,
        );
        process.exitCode = 1;
        return;
      }

      // Revoke all active API keys for this principal.
      if (await db.schema.hasTable("api_keys")) {
        await db("api_keys")
          .where("principal_id", id)
          .whereNull("revoked_at")
          .update({ revoked_at: new Date().toISOString() });
      }

      await db("principals").where("id", id).delete();
      console.log(`Principal "${row.display_name}" (${id}) deleted.`);
    });
}
