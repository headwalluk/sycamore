import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("api_keys", (table) => {
    table.text("id").primary();
    table.text("principal_id").notNullable().references("id").inTable("principals");
    table.text("key_id").notNullable().unique(); // short prefix for identification
    table.text("key_hash").notNullable(); // scrypt hash with algorithm prefix
    table.text("scopes").notNullable(); // JSON array of scope strings
    table.text("label").notNullable(); // human-readable label
    table.text("created_at").notNullable();
    table.text("expires_at"); // nullable; optional expiry
    table.text("last_used_at"); // nullable; opportunistic tracking
    table.text("revoked_at"); // nullable; non-null = inactive
    table.text("metadata").notNullable().defaultTo("{}");

    table.index(["principal_id"], "idx_api_keys_principal_id");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("api_keys");
}
