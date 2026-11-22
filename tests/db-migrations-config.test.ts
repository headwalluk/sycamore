import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Knex } from "knex";
import { alignMigrationNames, getMigrationsConfig } from "../src/db/migrations-config.js";
import { createTestDb } from "./helpers/db.js";

describe("getMigrationsConfig", () => {
  it("returns a real, existing migrations directory", () => {
    const cfg = getMigrationsConfig();
    expect(cfg.directory).toBeTruthy();
    expect(existsSync(cfg.directory)).toBe(true);
  });

  it("uses an absolute path resolved from this module's location", () => {
    // No relative-to-cwd hardcoding — that was the bug this helper
    // exists to prevent. Production npm-installed packages don't have
    // a `./src` relative to the operator's cwd.
    const cfg = getMigrationsConfig();
    expect(cfg.directory.startsWith("/")).toBe(true);
  });

  it("returns extension `ts` when running TS source via tsx (vitest path)", () => {
    // Vitest loads tests via tsx so this module's URL ends with `.ts`.
    // After `npm run build`, the compiled module would return `js` —
    // exercised at run-time on production hosts but not in this suite.
    const cfg = getMigrationsConfig();
    expect(cfg.extension).toBe("ts");
  });

  it("the resolved directory contains migration files matching the chosen extension", () => {
    const cfg = getMigrationsConfig();
    const files = readdirSync(cfg.directory);
    const matching = files.filter((f) => f.endsWith(`.${cfg.extension}`));
    // Sycamore's migration history has ≥1 file by construction.
    expect(matching.length).toBeGreaterThan(0);
  });

  it("points at a sibling `migrations/` directory of this module", () => {
    // The helper's contract: directory is always
    // `<dirname-of-helper>/migrations`. When this module lives at
    // `src/db/migrations-config.ts`, that's `src/db/migrations`. When
    // compiled to `dist/db/migrations-config.js`, it's
    // `dist/db/migrations`. Either way, parent of `migrations` is
    // `db`, parent of that is either `src` or `dist`.
    const cfg = getMigrationsConfig();
    const parent = resolve(cfg.directory, "..");
    expect(parent.endsWith("/db")).toBe(true);
  });
});

describe("alignMigrationNames", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it("renames records made by the other build so knex sees them as applied", async () => {
    // A database migrated by the compiled build, opened from source (vitest runs `.ts`).
    await db("knex_migrations").update({ name: db.raw("replace(name, '.ts', '.js')") });
    await expect(db.migrate.list()).rejects.toThrow(/corrupt/);

    const total = ((await db("knex_migrations").count({ n: "*" })) as { n: number }[])[0].n;
    expect(await alignMigrationNames(db)).toBe(total);

    const [, pending] = (await db.migrate.list()) as [unknown[], unknown[]];
    expect(pending).toEqual([]);
    expect(await alignMigrationNames(db)).toBe(0);
  });

  it("leaves a record with no counterpart on disk, so a genuinely missing migration still fails", async () => {
    await db("knex_migrations").insert({
      name: "20990101000000_from_the_future.js",
      batch: 99,
      migration_time: new Date(),
    });
    expect(await alignMigrationNames(db)).toBe(0);
    await expect(db.migrate.list()).rejects.toThrow(/20990101000000_from_the_future\.js/);
  });
});
