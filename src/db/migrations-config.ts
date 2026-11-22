/**
 * Resolve the knex migrations directory + extension.
 *
 * In TS source, this module lives at `src/db/migrations-config.ts`
 * with sibling migrations at `src/db/migrations/*.ts`. After
 * `npm run build` it lives at `dist/db/migrations-config.js` with
 * siblings at `dist/db/migrations/*.js`. Either way the migrations
 * directory is a sibling of this module — but knex's `extension`
 * filter has to match what's actually on disk, so we detect dev vs
 * compiled by looking at this file's own URL.
 *
 * Without this, hardcoding `directory: "./src/db/migrations"` blows
 * up in two ways on a production npm install: the relative path
 * resolves against `process.cwd()` (often the operator's home), and
 * the package's compiled-only layout has no `src/` at all. The
 * daemon's startup auto-migrate (dev-only) limped along because
 * `npm run dev` happens to run from the project root, but
 * `sycamore db migrate` from a globally-installed package needs
 * package-relative resolution.
 */

import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Knex } from "knex";
import { log } from "../lib/log.js";

/** Knex's default migration-tracking table (we don't override it). */
const MIGRATIONS_TABLE = "knex_migrations";

export interface MigrationsConfig {
  directory: string;
  extension: "ts" | "js";
}

/**
 * Compute the knex migrations config for the current build mode.
 * `directory` always points at a sibling `migrations/` next to this
 * module; `extension` is `"ts"` when this module was loaded from a
 * `.ts` file (dev / tsx) and `"js"` when loaded as compiled JS.
 */
export function getMigrationsConfig(): MigrationsConfig {
  const sourceFile = fileURLToPath(import.meta.url);
  const directory = `${dirname(sourceFile)}/migrations`;
  const extension = sourceFile.endsWith(".ts") ? "ts" : "js";
  return { directory, extension };
}

/**
 * Make the recorded migration names match this build's extension.
 *
 * Knex records each applied migration by filename, extension included, and
 * compares names exactly. A database migrated by `npm run dev` (tsx, `.ts`
 * names) then opened by the compiled build (`.js` files) looks "corrupt" to
 * knex: every recorded `.ts` migration is "missing". That's the normal state
 * of a node that switches between dev and production against one database
 * (Coop, via coop-mode.sh), and of any copy of a production database opened
 * from source.
 *
 * So before knex checks, rename recorded `<name>.ts` to `<name>.js` (or the
 * reverse) wherever this build has that migration on disk. Names with no
 * counterpart on disk are left alone, so a genuinely missing migration still
 * fails knex's check. Returns how many records were renamed.
 */
export async function alignMigrationNames(db: Knex): Promise<number> {
  const hasTable = await db.schema.hasTable(MIGRATIONS_TABLE);
  if (!hasTable) return 0;

  const { directory, extension } = getMigrationsConfig();
  const otherExtension = extension === "ts" ? "js" : "ts";
  const onDisk = new Set(
    readdirSync(directory)
      .filter((file) => file.endsWith(`.${extension}`) && !file.endsWith(".d.ts"))
      .map((file) => file.slice(0, -(extension.length + 1))),
  );

  const rows = (await db(MIGRATIONS_TABLE)
    .where("name", "like", `%.${otherExtension}`)
    .select("id", "name")) as { id: number; name: string }[];
  const renames = rows
    .map((row) => ({ id: row.id, base: row.name.slice(0, -(otherExtension.length + 1)) }))
    .filter((row) => onDisk.has(row.base));
  if (renames.length === 0) return 0;

  await db.transaction(async (trx) => {
    for (const row of renames) {
      await trx(MIGRATIONS_TABLE)
        .where("id", row.id)
        .update({ name: `${row.base}.${extension}` });
    }
  });
  log.info("renamed migration records to match this build", {
    count: renames.length,
    from: otherExtension,
    to: extension,
  });
  return renames.length;
}
