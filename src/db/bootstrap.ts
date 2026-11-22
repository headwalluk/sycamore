/**
 * Database bootstrap: migrations, operator-principal resolution, crash
 * recovery.
 *
 * In development mode, migrations run automatically on startup so the
 * developer never has to remember `npm run migrate:latest`. In production,
 * migrations must be run explicitly.
 *
 * The operator principal is resolved via `resolveOperatorPrincipal`: in
 * production it's whichever principal the admin CLI created; in dev it
 * prefers an operator-created principal if one exists and otherwise falls
 * back to a seeded `Developer` row so first-run dev-mode bootstrap still
 * works without any CLI steps.
 *
 * Crash recovery marks any in-flight turns (completed_at IS NULL) as
 * failed on startup — they were interrupted by a previous crash or
 * unclean shutdown and will never complete.
 */

import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { ensureSelfContact } from "../contacts/self-contact.js";
import { alignMigrationNames } from "./migrations-config.js";
import { DEV_PRINCIPAL } from "../constants.js";

const DEV_PRINCIPAL_ID = DEV_PRINCIPAL.ID;
const DEV_PRINCIPAL_DISPLAY_NAME = DEV_PRINCIPAL.DISPLAY_NAME;

/**
 * Run pending migrations. In development, this is automatic. In production the
 * operator runs them explicitly (`sycamore database migrate`), so here we only
 * check: pending migrations mean new features run against a schema that
 * doesn't have their tables yet, which must be loud, not a debug line.
 */
export async function runMigrations(db: Knex, env: string): Promise<void> {
  await alignMigrationNames(db);
  if (env === "production") {
    const [, pending] = (await db.migrate.list()) as [
      unknown[],
      { file?: string; name?: string }[],
    ];
    if (pending.length > 0) {
      log.warn("database has pending migrations: run `sycamore database migrate` and restart", {
        count: pending.length,
        migrations: pending.map((m) => m.file ?? m.name ?? String(m)),
      });
    } else {
      log.debug("database up to date, no pending migrations");
    }
    return;
  }

  const [batch, migrations] = await db.migrate.latest();
  if ((migrations as string[]).length > 0) {
    log.info("migrations applied", {
      batch,
      count: (migrations as string[]).length,
      migrations,
    });
  } else {
    log.debug("database up to date, no pending migrations");
  }
}

/**
 * Resolve the principal that represents the operator of this node — used
 * to own conversations created by non-authenticated surfaces (the
 * scheduler, event triggers, programs).
 *
 * Resolution order:
 *   1. Production — the first existing principal. Throws if none, since
 *      in production principals are created via the admin CLI.
 *   2. Development — any existing non-`Developer` principal (i.e. one
 *      the operator has explicitly created via `sycamore principal
 *      create`). This is the real operator; prefer it when present so
 *      that tools like `task_list` see the same principal from both
 *      the CLI (authenticated via SO_PEERCRED) and the scheduler.
 *   3. Development, no operator principal yet — fall back to the
 *      `Developer` seed row, creating it if missing. Keeps first-run
 *      dev-mode bootstrap working without any CLI steps.
 */
export async function resolveOperatorPrincipal(db: Knex, env: string): Promise<string> {
  if (env === "production") {
    // In production, principals are created via the admin CLI.
    const first = await db("principals").first();
    if (!first) {
      throw new Error("No principals exist. Create one with: sycamore principal create");
    }
    return first.id as string;
  }

  // Dev mode: prefer an operator-created principal over the Developer seed,
  // so once the operator has run `sycamore principal create` the daemon
  // picks their identity up everywhere — including gateway-originated
  // conversations that would otherwise stay stamped with `Developer`.
  const operator = await db("principals").whereNot("id", DEV_PRINCIPAL_ID).first();
  if (operator) {
    return operator.id as string;
  }

  const existing = await db("principals").where("id", DEV_PRINCIPAL_ID).first();
  if (existing) {
    // Defensive: ensure the self-contact invariant still holds even if
    // the backfill migration was rolled back or the row deleted. Cheap
    // when the contact already exists.
    await ensureSelfContact(db, {
      id: DEV_PRINCIPAL_ID,
      display_name: (existing.display_name as string) ?? DEV_PRINCIPAL_DISPLAY_NAME,
    });
    return DEV_PRINCIPAL_ID;
  }

  await db("principals").insert({
    id: DEV_PRINCIPAL_ID,
    kind: "user",
    display_name: DEV_PRINCIPAL_DISPLAY_NAME,
    auth_metadata: "{}",
    created_at: new Date().toISOString(),
  });
  await ensureSelfContact(db, {
    id: DEV_PRINCIPAL_ID,
    display_name: DEV_PRINCIPAL_DISPLAY_NAME,
  });
  log.info("dev principal created", { id: DEV_PRINCIPAL_ID, name: DEV_PRINCIPAL_DISPLAY_NAME });
  return DEV_PRINCIPAL_ID;
}

/**
 * Mark any in-flight turns as failed. These are turns that were being
 * processed when the previous instance crashed or was killed. They have
 * `completed_at IS NULL` and will never complete — mark them so the
 * conversation history is consistent.
 *
 * Runs on every startup, in all environments.
 */
export async function recoverInflightTurns(db: Knex): Promise<number> {
  const now = new Date().toISOString();
  const errorBlocks = JSON.stringify([
    { type: "text", text: "[Error: turn interrupted by server shutdown or crash]" },
  ]);

  const count = await db("turns").whereNull("completed_at").update({
    completed_at: now,
    assistant_blocks: errorBlocks,
  });

  if (count > 0) {
    log.warn("recovered in-flight turns from previous crash", { count });
  } else {
    log.debug("no in-flight turns to recover");
  }

  return count;
}

/**
 * Clear stale program locks (`running_since`) left by a crash mid-iteration
 * (M46.1). At startup nothing is actually running, so any held lock is stale.
 * Clearing it lets the program re-run on the next tick — its `next_run_at` was
 * never advanced past the interrupted fire, so it's still due. Safe to call
 * when the `programs` table doesn't exist yet (returns 0).
 */
export async function recoverRunningPrograms(db: Knex): Promise<number> {
  const hasPrograms = await db.schema.hasTable("programs");
  if (!hasPrograms) return 0;

  const now = new Date().toISOString();
  const cleared = await db("programs")
    .whereNotNull("running_since")
    .update({ running_since: null, updated_at: now });

  if (cleared > 0) {
    log.warn("recovered stale program locks from previous crash", { cleared });
  } else {
    log.debug("no stale program locks to recover");
  }
  return cleared;
}

/**
 * Reset trigger_queue rows stuck in 'processing' state from a previous
 * crash. Sets them back to 'pending' with attempts incremented, so the
 * scheduler picks them up on the next tick.
 *
 * Runs on every startup, in all environments. Safe to call even when
 * the trigger_queue table doesn't exist yet (returns 0).
 */
export async function recoverInflightTriggers(db: Knex): Promise<number> {
  const hasTable = await db.schema.hasTable("trigger_queue");
  if (!hasTable) return 0;

  const count = await db("trigger_queue")
    .where("status", "processing")
    .update({
      status: "pending",
      picked_up_at: null,
      attempts: db.raw("attempts + 1"),
    });

  if (count > 0) {
    log.warn("recovered in-flight triggers from previous crash", { count });
  } else {
    log.debug("no in-flight triggers to recover");
  }

  return count;
}
