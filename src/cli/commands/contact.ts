/**
 * Contact management commands (address book).
 *
 * Contacts represent the humans and entities the agent knows about.
 * Each contact can have multiple identifiers (email, phone,
 * posix_login, etc.) and can optionally be linked to a principal.
 */

import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { Command } from "commander";
import type { Knex } from "knex";
import { table, kv, localWithRelative, relativeTime, shortId } from "../format.js";
import { generateUniqueSlug } from "../../contacts/slugify.js";
import { resolveDirectories } from "../../directories.js";
import {
  findContact,
  findContactWithIdentifiers,
  listContactsWithCounts,
} from "../../contacts/queries.js";
import {
  buildContactBioBlock,
  parseContactMetadata,
  readRawContactMetadata,
} from "../../contacts/bio-loader.js";
import { computeAge, parseDob } from "../../contacts/age.js";

export function registerContactCommands(program: Command, db: Knex): void {
  const cmd = program.command("contact").description("Manage the address book");

  // ── create ──────────────────────────────────────────────────────

  cmd
    .command("create")
    .description("Create a new contact")
    .requiredOption("--name <display_name>", "Display name")
    .option("--notes <notes>", "Free-form notes")
    .option(
      "--agent",
      "Mark this contact as another autonomous agent (enables inter-agent " +
        "politeness-spiral guard on Flow A dispatches). Default: human.",
      false,
    )
    .action(async (opts: { name: string; notes?: string; agent: boolean }) => {
      const id = randomUUID();
      const slug = await generateUniqueSlug(db, opts.name);
      const ts = new Date().toISOString();

      const bioPath = `${slug}.md`;

      const metadata: Record<string, unknown> = {};
      if (opts.agent) metadata.is_agent = true;

      await db("contacts").insert({
        id,
        display_name: opts.name,
        slug,
        principal_id: null,
        bio_path: bioPath,
        notes: opts.notes ?? null,
        created_at: ts,
        updated_at: ts,
        metadata: JSON.stringify(metadata),
      });

      // Write a placeholder bio file if it doesn't exist.
      const dirs = resolveDirectories();
      const bioFullPath = join(dirs.addressBook, bioPath);
      if (!existsSync(bioFullPath)) {
        mkdirSync(dirname(bioFullPath), { recursive: true });
        writeFileSync(
          bioFullPath,
          `# ${opts.name}\n\n## Bio\n\n_(Edit this file to describe ${opts.name}.)_\n`,
          "utf-8",
        );
      }

      console.log(`Contact created.\n`);
      console.log(
        kv([
          ["ID", id],
          ["Name", opts.name],
          ["Slug", slug],
          ["Bio file", bioFullPath],
          ["Kind", opts.agent ? "agent" : "human"],
        ]),
      );
    });

  // ── list ────────────────────────────────────────────────────────

  cmd
    .command("list")
    .description("List all contacts")
    .action(async () => {
      const rows = await listContactsWithCounts(db);
      if (rows.length === 0) {
        console.log("No contacts found.");
        return;
      }

      const data = rows.map((r) => [
        shortId(r.id),
        r.display_name,
        r.slug,
        r.principal_id ? shortId(r.principal_id) : "-",
        String(r.identifier_count),
        relativeTime(r.created_at),
      ]);
      console.log(table(["ID", "Name", "Slug", "Principal", "IDs", "Created"], data));
    });

  // ── show ────────────────────────────────────────────────────────

  cmd
    .command("show <id-or-slug>")
    .description("Show contact details including identifiers")
    .action(async (idOrSlug: string) => {
      const contact = await findContactWithIdentifiers(db, idOrSlug);
      if (!contact) {
        console.error(`Contact "${idOrSlug}" not found.`);
        process.exitCode = 1;
        return;
      }

      const metadata = parseContactMetadata(contact.metadata);
      const dobLine =
        metadata.dob && parseDob(metadata.dob) !== null
          ? `${metadata.dob} (currently ${computeAge(metadata.dob) ?? "?"} years old)`
          : metadata.dob
            ? `${metadata.dob} (unparseable)`
            : "(none)";

      const pairs: Array<[string, string]> = [
        ["ID", contact.id],
        ["Name", contact.display_name],
        ["Slug", contact.slug],
        ["Kind", metadata.is_agent ? "agent" : "human"],
        ["Headline", metadata.headline ?? "(not generated yet)"],
        ["Principal", contact.principal_id ?? "(none)"],
        ["Bio path", contact.bio_path ?? "(none)"],
        ["Date of birth", dobLine],
        ["Notes", contact.notes ?? "(none)"],
        ["Created", localWithRelative(contact.created_at)],
        ["Updated", localWithRelative(contact.updated_at)],
      ];
      console.log(kv(pairs));

      if (contact.identifiers.length === 0) {
        console.log("\n  No identifiers.");
      } else {
        console.log("\n  Identifiers:\n");
        const idData = contact.identifiers.map((i) => {
          const flags: string[] = [];
          if (i.is_primary) flags.push("primary");
          if (i.gateway_allowed) flags.push("gateway");
          if (i.verified) flags.push("verified");
          return [i.id, i.kind, i.value, i.label ?? "-", flags.length > 0 ? flags.join(", ") : "-"];
        });
        console.log(table(["ID", "Kind", "Value", "Label", "Flags"], idData));
      }

      // Bio preview — render exactly what the agent would see in
      // its system context (operator-authored bio markdown plus the
      // auto-generated age line when DOB is set).
      const dirs = resolveDirectories();
      const bioBlock = await buildContactBioBlock(contact, dirs.addressBook, "en-GB");
      if (bioBlock) {
        console.log("\n  Bio (as the agent will see it):\n");
        for (const line of bioBlock.split("\n")) {
          console.log(`    ${line}`);
        }
      }
    });

  // ── set ─────────────────────────────────────────────────────────

  cmd
    .command("set <id-or-slug>")
    .description("Update contact attributes")
    .option(
      "--name <display_name>",
      "Update the contact's display name. NULLs the cached headline so the " +
        "next chat refreshes the agent's awareness.",
    )
    .option("--dob <YYYY-MM-DD>", "Set or clear the date of birth (pass an empty string to clear)")
    .option(
      "--agent",
      "Mark this contact as another autonomous agent (enables inter-agent " +
        "politeness-spiral guard).",
    )
    .option("--no-agent", "Mark this contact as a human (clears the is_agent flag).")
    .action(async (idOrSlug: string, opts: { name?: string; dob?: string; agent?: boolean }) => {
      const contact = await findContact(db, idOrSlug);
      if (!contact) {
        console.error(`Contact "${idOrSlug}" not found.`);
        process.exitCode = 1;
        return;
      }

      // Read against the *raw* JSON so we never strip operator-set keys
      // the typed parser doesn't yet recognise — same write-path discipline
      // headline-sweep and contact_note_add use.
      const rawMeta = readRawContactMetadata(contact.metadata);

      const messages: string[] = [];

      // No flags? Tell the operator and exit — better than silently
      // doing nothing.
      if (opts.name === undefined && opts.dob === undefined && opts.agent === undefined) {
        console.error(
          "Nothing to set. Pass --name <display_name>, --dob <YYYY-MM-DD> " +
            "(or --dob '' to clear), --agent, or --no-agent.",
        );
        process.exitCode = 1;
        return;
      }

      // Track the contacts-row update fields separately from the metadata
      // JSON. --name updates contacts.display_name + (because the headline
      // is generated FROM the display name) NULLs the cached headline.
      const rowUpdates: Record<string, unknown> = {};

      if (opts.name !== undefined) {
        const trimmed = opts.name.trim();
        if (trimmed.length === 0) {
          console.error("--name must be a non-empty string.");
          process.exitCode = 1;
          return;
        }
        rowUpdates.display_name = trimmed;
        // Clear the cached headline + timestamp — the headline generator
        // includes the display name in its prompt, so a rename should
        // trigger regeneration on the next dream / JIT roster build.
        delete rawMeta.headline;
        delete rawMeta.headline_generated_at;
        messages.push(`Renamed "${contact.display_name}" to "${trimmed}".`);
      }

      if (opts.dob !== undefined) {
        if (opts.dob === "") {
          delete rawMeta.dob;
          messages.push(`Cleared date of birth on contact "${contact.display_name}".`);
        } else {
          if (parseDob(opts.dob) === null) {
            console.error(`Invalid date of birth: "${opts.dob}". Expected ISO 8601 (YYYY-MM-DD).`);
            process.exitCode = 1;
            return;
          }
          rawMeta.dob = opts.dob;
          const age = computeAge(opts.dob);
          messages.push(
            `Set date of birth on contact "${contact.display_name}" to ${opts.dob}` +
              (age !== null ? ` (currently ${age} years old).` : "."),
          );
        }
      }

      if (opts.agent !== undefined) {
        if (opts.agent) {
          rawMeta.is_agent = true;
          messages.push(`Marked "${contact.display_name}" as an agent.`);
        } else {
          delete rawMeta.is_agent;
          messages.push(`Marked "${contact.display_name}" as a human (cleared is_agent).`);
        }
      }

      const ts = new Date().toISOString();
      await db("contacts")
        .where("id", contact.id)
        .update({
          ...rowUpdates,
          metadata: JSON.stringify(rawMeta),
          updated_at: ts,
        });

      for (const msg of messages) console.log(msg);
    });

  // ── add-id ──────────────────────────────────────────────────────

  cmd
    .command("add-id <contact>")
    .description("Add an identifier to a contact")
    .requiredOption("--kind <kind>", "Identifier kind (email, phone, posix_login, ...)")
    .requiredOption("--value <value>", "The identifier value")
    .option("--label <label>", "Label (work, personal, mobile, ...)")
    .option("--primary", "Mark as primary for this kind", false)
    .option("--gateway", "Allow inbound gateway access via this identifier", false)
    .action(
      async (
        contactRef: string,
        opts: {
          kind: string;
          value: string;
          label?: string;
          primary: boolean;
          gateway: boolean;
        },
      ) => {
        const contact = await findContact(db, contactRef);
        if (!contact) {
          console.error(`Contact "${contactRef}" not found.`);
          process.exitCode = 1;
          return;
        }

        // Check for duplicate (kind, value).
        const existing = await db("contact_identifiers")
          .where("kind", opts.kind)
          .where("value", opts.value)
          .first();
        if (existing) {
          console.error(
            `Identifier ${opts.kind}:${opts.value} already exists (on contact ${existing.contact_id as string}).`,
          );
          process.exitCode = 1;
          return;
        }

        // If marking as primary, clear existing primary for this (contact, kind).
        if (opts.primary) {
          await db("contact_identifiers")
            .where("contact_id", contact.id)
            .where("kind", opts.kind)
            .update({ is_primary: 0 });
        }

        const id = randomUUID();
        await db("contact_identifiers").insert({
          id,
          contact_id: contact.id,
          kind: opts.kind,
          value: opts.value,
          label: opts.label ?? null,
          is_primary: opts.primary ? 1 : 0,
          gateway_allowed: opts.gateway ? 1 : 0,
          verified: 0,
          created_at: new Date().toISOString(),
        });

        await db("contacts").where("id", contact.id).update({
          updated_at: new Date().toISOString(),
        });

        const flags: string[] = [];
        if (opts.primary) flags.push("primary");
        if (opts.gateway) flags.push("gateway");

        console.log(`Identifier added to ${contact.display_name}.\n`);
        console.log(
          kv([
            ["ID", id],
            ["Kind", opts.kind],
            ["Value", opts.value],
            ["Label", opts.label ?? "(none)"],
            ["Flags", flags.length > 0 ? flags.join(", ") : "(none)"],
          ]),
        );
      },
    );

  // ── remove-id ───────────────────────────────────────────────────

  cmd
    .command("remove-id <identifier-id>")
    .description("Remove an identifier")
    .action(async (identifierId: string) => {
      const row = await db("contact_identifiers").where("id", identifierId).first();
      if (!row) {
        console.error(`Identifier "${identifierId}" not found.`);
        process.exitCode = 1;
        return;
      }

      await db("contact_identifiers").where("id", identifierId).delete();

      await db("contacts")
        .where("id", row.contact_id as string)
        .update({
          updated_at: new Date().toISOString(),
        });

      console.log(`Identifier ${row.kind as string}:${row.value as string} removed.`);
    });

  // ── set-id (alias: set-flags) ────────────────────────────────────
  //
  // Aliased as `set-id` so operators discover it as the natural sibling
  // of `add-id` and `remove-id`. The original `set-flags` name is
  // preserved as the primary-name-aliased path so existing muscle
  // memory keeps working — operators who learned it before v0.32.6
  // don't have to relearn anything.

  cmd
    .command("set-id <identifier-id>")
    .alias("set-flags")
    .description("Update an identifier's flags or label without delete-and-readd")
    .option("--primary", "Mark as primary for this kind")
    .option("--no-primary", "Clear primary flag")
    .option("--gateway", "Allow inbound gateway access")
    .option("--no-gateway", "Disallow inbound gateway access")
    .option("--verified", "Mark as verified")
    .option("--no-verified", "Clear verified flag")
    .option("--label <text>", "Set the label (work, personal, …); pass an empty string to clear")
    .action(
      async (
        identifierId: string,
        opts: {
          primary?: boolean;
          gateway?: boolean;
          verified?: boolean;
          label?: string;
        },
      ) => {
        const row = await db("contact_identifiers").where("id", identifierId).first();
        if (!row) {
          console.error(`Identifier "${identifierId}" not found.`);
          process.exitCode = 1;
          return;
        }

        const updates: Record<string, number | string | null> = {};

        if (opts.primary !== undefined) {
          if (opts.primary) {
            // Clear existing primary for this (contact, kind) first.
            await db("contact_identifiers")
              .where("contact_id", row.contact_id as string)
              .where("kind", row.kind as string)
              .update({ is_primary: 0 });
          }
          updates.is_primary = opts.primary ? 1 : 0;
        }

        if (opts.gateway !== undefined) {
          updates.gateway_allowed = opts.gateway ? 1 : 0;
        }

        if (opts.verified !== undefined) {
          updates.verified = opts.verified ? 1 : 0;
        }

        if (opts.label !== undefined) {
          // Empty string → clear (NULL). Anything else stored verbatim.
          updates.label = opts.label === "" ? null : opts.label;
        }

        if (Object.keys(updates).length === 0) {
          console.error(
            "No changes specified. Use --primary / --no-primary, --gateway / --no-gateway, " +
              "--verified / --no-verified, or --label <text>.",
          );
          process.exitCode = 1;
          return;
        }

        await db("contact_identifiers").where("id", identifierId).update(updates);

        await db("contacts")
          .where("id", row.contact_id as string)
          .update({ updated_at: new Date().toISOString() });

        const current = await db("contact_identifiers").where("id", identifierId).first();
        const flags: string[] = [];
        if (current.is_primary) flags.push("primary");
        if (current.gateway_allowed) flags.push("gateway");
        if (current.verified) flags.push("verified");

        const labelLabel = current.label ? ` [label: ${current.label as string}]` : "";
        console.log(
          `Updated ${row.kind as string}:${row.value as string} → ${flags.length > 0 ? flags.join(", ") : "(no flags)"}${labelLabel}`,
        );
      },
    );

  // ── link-principal ──────────────────────────────────────────────

  cmd
    .command("link-principal <contact> <principal-id>")
    .description("Link a contact to a principal")
    .action(async (contactRef: string, principalId: string) => {
      const contact = await findContact(db, contactRef);
      if (!contact) {
        console.error(`Contact "${contactRef}" not found.`);
        process.exitCode = 1;
        return;
      }

      const principal = await db("principals").where("id", principalId).first();
      if (!principal) {
        console.error(`Principal "${principalId}" not found.`);
        process.exitCode = 1;
        return;
      }

      // Check if another contact already links to this principal.
      const existingLink = await db("contacts")
        .where("principal_id", principalId)
        .whereNot("id", contact.id)
        .first();
      if (existingLink) {
        console.error(
          `Principal "${principalId}" is already linked to contact "${existingLink.display_name as string}" (${existingLink.slug as string}).`,
        );
        process.exitCode = 1;
        return;
      }

      await db("contacts").where("id", contact.id).update({
        principal_id: principalId,
        updated_at: new Date().toISOString(),
      });

      console.log(`Contact "${contact.display_name}" linked to principal ${shortId(principalId)}.`);
    });

  // ── unlink-principal ────────────────────────────────────────────

  cmd
    .command("unlink-principal <contact>")
    .description("Remove the principal link from a contact")
    .action(async (contactRef: string) => {
      const contact = await findContact(db, contactRef);
      if (!contact) {
        console.error(`Contact "${contactRef}" not found.`);
        process.exitCode = 1;
        return;
      }

      if (!contact.principal_id) {
        console.error(`Contact "${contact.display_name}" is not linked to any principal.`);
        process.exitCode = 1;
        return;
      }

      await db("contacts").where("id", contact.id).update({
        principal_id: null,
        updated_at: new Date().toISOString(),
      });

      console.log(`Contact "${contact.display_name}" unlinked from principal.`);
    });

  // ── delete ──────────────────────────────────────────────────────

  cmd
    .command("delete <id-or-slug>")
    .description("Delete a contact and all its identifiers")
    .option("--force", "Skip confirmation for contacts with identifiers")
    .action(async (idOrSlug: string, opts: { force?: boolean }) => {
      const contact = await findContactWithIdentifiers(db, idOrSlug);
      if (!contact) {
        console.error(`Contact "${idOrSlug}" not found.`);
        process.exitCode = 1;
        return;
      }

      if (contact.identifiers.length > 0 && !opts.force) {
        console.error(
          `Contact "${contact.display_name}" has ${contact.identifiers.length} identifier(s). Use --force to delete anyway.`,
        );
        process.exitCode = 1;
        return;
      }

      // Delete identifiers first (FK constraint).
      await db("contact_identifiers").where("contact_id", contact.id).delete();
      await db("contacts").where("id", contact.id).delete();

      console.log(`Contact "${contact.display_name}" (${contact.slug}) deleted.`);
    });
}
