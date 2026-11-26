/**
 * Sycamore admin CLI.
 *
 * The operator's primary interface to Sycamore outside of LLM chat.
 * Manages principals, API keys, conversations, triggers, and database
 * operations. Accesses the database directly — works whether or not
 * the agent is running.
 *
 * Usage:
 *   ./bin/sycamore [command] [options]
 *   ./bin/sycamore --help
 */

import { log } from "../lib/log.js";
import { reportCliError } from "./cli-error.js";
import { createCliDb } from "./db.js";
import { createRootProgram } from "./root-program.js";
import { registerPrincipalCommands } from "./commands/principal.js";
import { registerApikeyCommands } from "./commands/apikey.js";
import { registerConversationCommands } from "./commands/conversation.js";
import { registerTriggerCommands } from "./commands/trigger.js";
import { registerDatabaseCommands } from "./commands/database.js";
import { registerContactCommands } from "./commands/contact.js";
import { registerProgramCommands } from "./commands/program.js";
import { registerHelpersCommands } from "./commands/helpers.js";
import { registerHousekeepingCommands } from "./commands/housekeeping.js";
import { registerCatalogCommands } from "./commands/catalog.js";
import { registerMemoryCommands } from "./commands/memory.js";
import { registerModelCommands } from "./commands/model.js";
import { registerSecretCommands } from "./commands/secret.js";
import { registerVaultCommands } from "./commands/vault.js";
import { registerBackupCommands } from "./commands/backup.js";
import { registerComponentsCommands } from "./commands/components.js";
import { registerAttachmentsCommands } from "./commands/attachments.js";

// A `--json` command's stdout carries only its JSON; log lines go to stderr.
const program = createRootProgram({ onJsonOutput: () => log.reserveStdout() });

let db: ReturnType<typeof createCliDb> | undefined;
try {
  // Create the DB connection (shared across all commands).
  db = createCliDb();

  // Register command groups.
  registerPrincipalCommands(program, db);
  registerApikeyCommands(program, db);
  registerConversationCommands(program, db);
  registerTriggerCommands(program, db);
  registerDatabaseCommands(program, db);
  registerContactCommands(program, db);
  registerProgramCommands(program, db);
  registerMemoryCommands(program, db);
  registerAttachmentsCommands(program, db);
  registerHelpersCommands(program);
  registerHousekeepingCommands(program);
  registerCatalogCommands(program);
  registerVaultCommands(program);
  registerBackupCommands(program);
  registerComponentsCommands(program);
  registerModelCommands(program);
  registerSecretCommands(program);

  // Parse and execute.
  await program.parseAsync(process.argv);
} catch (error) {
  reportCliError(error);
} finally {
  await db?.destroy();
}
