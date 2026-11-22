import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("principals", (t) => {
    t.text("id").primary();
    t.text("kind").notNullable();
    t.text("display_name").notNullable();
    t.text("auth_metadata").notNullable().defaultTo("{}");
    t.text("created_at").notNullable();

    t.index(["kind"]);
    t.index(["display_name"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("principals");
}
