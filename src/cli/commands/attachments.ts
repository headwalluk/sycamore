/**
 * Attachment commands (M59).
 *
 *   sycamore attachments prune  — delete copies past their expiry now
 *
 * The daemon prunes at startup and once a day. This runs the same prune by
 * hand, and is the fix `sycamore doctor` prints when it finds stale copies.
 */

import { join } from "node:path";
import { Command } from "commander";
import type { Knex } from "knex";
import { pruneExpiredAttachments } from "../../attachments/store.js";
import { ATTACHMENT_LIMITS } from "../../constants.js";
import { resolveDirectories } from "../../directories.js";

export function registerAttachmentsCommands(program: Command, db: Knex): void {
  const cmd = program.command("attachments").description("Files the agent attached in chat");

  cmd
    .command("prune")
    .description("Delete attached copies past their expiry (the daemon also does this daily)")
    .action(async () => {
      const store = join(resolveDirectories().data, ATTACHMENT_LIMITS.SUBDIR);
      try {
        const summary = await pruneExpiredAttachments(db, store);
        console.log(
          `Removed ${summary.removed} expired cop${summary.removed === 1 ? "y" : "ies"}` +
            (summary.missing > 0 ? `, ${summary.missing} already gone` : "") +
            (summary.emptyFoldersRemoved > 0
              ? `, ${summary.emptyFoldersRemoved} empty folder(s)`
              : "") +
            ".",
        );
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
}
