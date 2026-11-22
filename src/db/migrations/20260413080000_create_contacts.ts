import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("contacts", (table) => {
    table.text("id").primary();
    table.text("display_name").notNullable();
    table.text("slug").notNullable().unique(); // kebab-case, derived from display_name
    table.text("principal_id").references("id").inTable("principals"); // nullable
    table.text("bio_path"); // nullable; relative path to bio markdown file
    table.text("notes"); // free-form operator/agent notes
    table.text("created_at").notNullable();
    table.text("updated_at").notNullable();
    table.text("metadata").notNullable().defaultTo("{}"); // JSON: tags, birthday, etc.

    table.index(["display_name"], "idx_contacts_display_name");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("contacts");
}
