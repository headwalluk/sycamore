import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("contact_identifiers", (table) => {
    table.text("id").primary();
    table.text("contact_id").notNullable().references("id").inTable("contacts");
    table.text("kind").notNullable(); // email / phone / whatsapp / signal / posix_login / ...
    table.text("value").notNullable(); // the actual identifier
    table.text("label"); // nullable: work / personal / mobile / etc.
    table.integer("is_primary").notNullable().defaultTo(0); // 0/1; preferred for this kind
    table.integer("gateway_allowed").notNullable().defaultTo(0); // 0/1; inbound gateway acceptance
    table.integer("verified").notNullable().defaultTo(0); // 0/1; operator-confirmed binding
    table.text("created_at").notNullable();

    // A given identifier can only belong to one contact.
    table.unique(["kind", "value"], { indexName: "idx_contact_identifiers_kind_value" });
    // Fast lookup by contact.
    table.index(["contact_id"], "idx_contact_identifiers_contact");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("contact_identifiers");
}
