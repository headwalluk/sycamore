/**
 * Trigger queue inspection commands.
 *
 * Read-only view of the scheduler's trigger queue. Useful for
 * debugging: see what's queued, what's processing, what failed,
 * and retry counts.
 */

import { Command } from "commander";
import type { Knex } from "knex";
import { table, kv, truncate, localWithRelative, relativeTime, shortId } from "../format.js";
import { rethrowUnlessSyntaxError } from "../../lib/expected-errors.js";

export function registerTriggerCommands(program: Command, db: Knex): void {
  const cmd = program.command("trigger").description("Inspect the trigger queue");

  cmd
    .command("list")
    .description("List trigger queue entries")
    .option("--status <status>", "Filter by status (default: all)")
    .option("--limit <n>", "Limit results", "20")
    .action(async (opts: { status?: string; limit: string }) => {
      let query = db("trigger_queue")
        .select("*")
        .orderBy("enqueued_at", "desc")
        .limit(parseInt(opts.limit, 10));

      if (opts.status) {
        query = query.where("status", opts.status);
      }

      const rows = await query;
      if (rows.length === 0) {
        console.log("No trigger queue entries found.");
        return;
      }

      const data = rows.map(
        (r: {
          id: string;
          kind: string;
          target_kind: string;
          target_id: string;
          status: string;
          attempts: number;
          enqueued_at: string;
        }) => [
          shortId(r.id),
          r.kind,
          r.target_kind,
          shortId(r.target_id),
          r.status,
          String(r.attempts),
          relativeTime(r.enqueued_at),
        ],
      );
      console.log(
        table(["ID", "Kind", "Target", "Target ID", "Status", "Attempts", "Enqueued"], data),
      );
    });

  cmd
    .command("show <id>")
    .description("Show trigger queue entry details")
    .action(async (id: string) => {
      const row = await db("trigger_queue").where("id", "like", `${id}%`).first();

      if (!row) {
        console.error(`Trigger "${id}" not found.`);
        process.exitCode = 1;
        return;
      }

      const pairs: Array<[string, string]> = [
        ["ID", row.id as string],
        ["Kind", row.kind as string],
        ["Target kind", row.target_kind as string],
        ["Target ID", row.target_id as string],
        ["Status", row.status as string],
        ["Attempts", String(row.attempts as number)],
        ["Enqueued", localWithRelative(row.enqueued_at as string)],
        ["Not before", row.not_before as string],
      ];

      if (row.picked_up_at) {
        pairs.push(["Picked up", row.picked_up_at as string]);
      }
      if (row.processed_at) {
        pairs.push(["Processed", row.processed_at as string]);
      }
      if (row.resulting_turn_id) {
        pairs.push(["Turn ID", row.resulting_turn_id as string]);
      }
      if (row.last_error) {
        pairs.push(["Last error", truncate(row.last_error as string, 80)]);
      }

      console.log(kv(pairs));

      // Show the payload.
      console.log("\nPayload:");
      try {
        const parsed = JSON.parse(row.payload as string) as unknown;
        console.log(`  ${JSON.stringify(parsed, null, 2).replace(/\n/g, "\n  ")}`);
      } catch (error) {
        rethrowUnlessSyntaxError(error);
        console.log(`  ${row.payload as string}`);
      }
    });
}
