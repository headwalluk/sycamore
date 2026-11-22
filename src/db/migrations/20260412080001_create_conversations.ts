import type { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable("conversations", (t) => {
    t.text("id").primary();
    t.text("principal_id").notNullable().references("id").inTable("principals");
    t.text("title").notNullable();
    t.text("model_alias").notNullable();
    t.text("created_at").notNullable();
    t.text("updated_at").notNullable();
    t.text("status").notNullable().defaultTo("active");
    t.text("metadata").notNullable().defaultTo("{}");

    t.index(["principal_id"]);
    t.index(["status"]);
    t.index(["updated_at"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("conversations");
}
